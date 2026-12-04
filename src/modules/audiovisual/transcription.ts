import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AudioProcessingError } from "../../kernel/errors.js";
import type {
  AudioMediaFormat,
  AudioTranscriptSegment,
  WhisperEngineKind,
} from "../../kernel/stage5-types.js";
import type { AudioEnvironmentInspector } from "./environment.js";

export const SUPPORTED_AUDIO_FORMATS: readonly AudioMediaFormat[] = [
  "mp3",
  "wav",
  "mp4",
  "webm",
  "m4a",
  "ogg",
  "flac",
];

export function formatAudioTimecode(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, "0")).join(":");
}

export function parseTimecodeToSeconds(tc: string): number {
  const clean = tc.trim().replace(",", ".");
  const parts = clean.split(":").map((p) => Number.parseFloat(p));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  if (parts.length === 2) return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  return parts[0] ?? 0;
}

/**
 * Parses SRT, WebVTT, or bracketed `[HH:MM:SS]` transcripts into normalized timestamped segments.
 */
export function parseTranscriptToSegments(raw: string): AudioTranscriptSegment[] {
  const normalized = raw.replace(/\r/g, "").trim();
  if (!normalized) return [];

  // SRT / WebVTT cue pattern: 00:00:01.000 --> 00:00:04.500
  const cueRegex =
    /(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)[^\n]*\n([\s\S]*?)(?=\n\n|\n\d+\n\d{1,2}:|$)/g;
  const segments: AudioTranscriptSegment[] = [];
  let match: RegExpExecArray | null = cueRegex.exec(normalized);
  let idx = 0;

  while (match !== null) {
    const startSec = parseTimecodeToSeconds(match[1] ?? "0");
    const endSec = Math.max(startSec, parseTimecodeToSeconds(match[2] ?? "0"));
    const text = (match[3] ?? "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length > 0) {
      segments.push({
        index: idx,
        startSeconds: startSec,
        endSeconds: endSec,
        timecode: formatAudioTimecode(startSec),
        text,
        confidence: null,
        incomplete: /\[inaudible\]|\[unintelligible\]|\.\.\.\s*$/i.test(text),
      });
      idx += 1;
    }
    match = cueRegex.exec(normalized);
  }
  if (segments.length > 0) return segments;

  // Bracketed timestamp lines: [00:02:15] Some explanation
  const lines = normalized.split("\n");
  const lineRegex = /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s*[-—:]?\s*(.+)$/;
  for (const line of lines) {
    const m = lineRegex.exec(line.trim());
    if (m?.[1] && m[2]) {
      const startSec = parseTimecodeToSeconds(m[1]);
      segments.push({
        index: segments.length,
        startSeconds: startSec,
        endSeconds: startSec + 15,
        timecode: formatAudioTimecode(startSec),
        text: m[2].trim(),
        confidence: null,
        incomplete: /\[inaudible\]|\[unintelligible\]/i.test(m[2]),
      });
    }
  }
  if (segments.length > 0) return segments;

  // Plain prose fallback: split into paragraph chunks without fabricating timestamps
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0);
  return paragraphs.map((text, i) => ({
    index: i,
    startSeconds: 0,
    endSeconds: 0,
    timecode: "00:00:00",
    text,
    confidence: null,
    incomplete: false,
  }));
}

export interface AudioTranscriptionRequest {
  filePath: string;
  format: AudioMediaFormat;
  model: "tiny" | "base" | "small" | "medium" | "large-v3";
  language?: string;
  segmentSeconds?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AudioTranscriptionResult {
  engine: WhisperEngineKind;
  model: string;
  language: string | null;
  durationSeconds: number | null;
  segments: AudioTranscriptSegment[];
  transcriptText: string;
  partial: boolean;
  warnings: string[];
}

export interface IAudioTranscriptionProvider {
  readonly id: string;
  readonly engine: WhisperEngineKind;
  isAvailable(): boolean;
  transcribe(request: AudioTranscriptionRequest): Promise<AudioTranscriptionResult>;
}

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AudioProcessingError("Audio process cancelled before start"));
      return;
    }
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new AudioProcessingError(`Audio process timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      child.kill();
      reject(new AudioProcessingError("Audio process cancelled by signal"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(
        new AudioProcessingError(`Failed to spawn '${command}': ${err.message}`, { cause: err }),
      );
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

/**
 * Local Whisper transcription provider supporting whisper.cpp (`whisper-cli`),
 * Python `faster-whisper`, and `openai-whisper` via `spawn` (`shell: false`),
 * with optional FFmpeg WAV extraction and segmentation. Never fabricates transcripts
 * when local binaries are absent.
 */
export class LocalWhisperTranscriptionProvider implements IAudioTranscriptionProvider {
  public readonly id = "local-whisper";
  public readonly engine: WhisperEngineKind = "whisper.cpp";

  constructor(private readonly inspector: AudioEnvironmentInspector) {}

  public isAvailable(): boolean {
    return this.inspector.inspect().readyForLocalTranscription;
  }

  public async transcribe(request: AudioTranscriptionRequest): Promise<AudioTranscriptionResult> {
    const env = this.inspector.inspect();
    const chosenEngine = env.availableEngines.find((e) => e.installed && e.binaryPath);
    if (!chosenEngine?.binaryPath) {
      throw new AudioProcessingError(
        "No local Whisper engine installed (checked whisper.cpp, faster-whisper, openai-whisper). Install a local engine before transcribing audio/video files.",
        { details: { env } },
      );
    }

    const timeoutMs = request.timeoutMs ?? 120_000;
    const warnings: string[] = [];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-audio-"));

    try {
      let inputForWhisper = request.filePath;
      let durationSeconds: number | null = null;

      // Probe duration with ffprobe if installed
      if (env.ffprobePath) {
        try {
          const probe = await runProcess(
            env.ffprobePath,
            [
              "-v",
              "error",
              "-show_entries",
              "format=duration",
              "-of",
              "default=noprint_wrappers=1:nokey=1",
              request.filePath,
            ],
            15_000,
            request.signal,
          );
          const parsedDur = Number.parseFloat(probe.stdout.trim());
          if (!Number.isNaN(parsedDur) && parsedDur > 0) {
            durationSeconds = Math.round(parsedDur * 100) / 100;
          }
        } catch {
          warnings.push("ffprobe duration inspection failed; continuing without exact duration.");
        }
      }

      // Extract 16kHz mono WAV if video or non-WAV and FFmpeg is available
      if (request.format !== "wav") {
        if (env.ffmpegPath) {
          const wavPath = path.join(tmpDir, "extracted.wav");
          const ff = await runProcess(
            env.ffmpegPath,
            [
              "-y",
              "-i",
              request.filePath,
              "-ar",
              "16000",
              "-ac",
              "1",
              "-c:a",
              "pcm_s16le",
              wavPath,
            ],
            timeoutMs,
            request.signal,
          );
          if (ff.exitCode !== 0 || !fs.existsSync(wavPath)) {
            throw new AudioProcessingError(
              `FFmpeg audio extraction failed (exit ${ff.exitCode}): ${ff.stderr.slice(0, 240)}`,
            );
          }
          inputForWhisper = wavPath;
        } else if (request.format === "mp4" || request.format === "webm") {
          throw new AudioProcessingError(
            `FFmpeg is required to extract audio from '${request.format}' video files.`,
          );
        } else {
          warnings.push(
            "FFmpeg not found; passing original audio file directly to Whisper engine.",
          );
        }
      }

      const outBase = path.join(tmpDir, "transcript");
      if (chosenEngine.engine === "whisper.cpp") {
        const modelSpec = env.models.find((m) => m.id === request.model);
        if (!modelSpec?.localPath) {
          throw new AudioProcessingError(
            `Whisper model '${request.model}' is not installed locally (expected ggml-${request.model}.bin).`,
          );
        }
        const args = [
          "-m",
          modelSpec.localPath,
          "-f",
          inputForWhisper,
          "-osrt",
          "-of",
          outBase,
          ...(request.language ? ["-l", request.language] : []),
        ];
        const res = await runProcess(chosenEngine.binaryPath, args, timeoutMs, request.signal);
        if (res.exitCode !== 0) {
          throw new AudioProcessingError(
            `whisper.cpp failed (exit ${res.exitCode}): ${res.stderr.slice(0, 260)}`,
          );
        }
        const srtFile = `${outBase}.srt`;
        const raw = fs.existsSync(srtFile) ? fs.readFileSync(srtFile, "utf8") : res.stdout;
        const segments = parseTranscriptToSegments(raw);
        return {
          engine: "whisper.cpp",
          model: request.model,
          language: request.language ?? null,
          durationSeconds,
          segments,
          transcriptText: segments.map((s) => `[${s.timecode}] ${s.text}`).join("\n"),
          partial: segments.some((s) => s.incomplete),
          warnings,
        };
      }

      if (chosenEngine.engine === "faster-whisper") {
        const pyScript = [
          "import json, sys",
          "from faster_whisper import WhisperModel",
          "model = WhisperModel(sys.argv[1], device='cpu', compute_type='int8')",
          "segs, info = model.transcribe(sys.argv[2], language=sys.argv[3] or None)",
          "out = {'language': info.language, 'duration': info.duration, 'segments': [{'start': s.start, 'end': s.end, 'text': s.text.strip()} for s in segs]}",
          "print(json.dumps(out))",
        ].join("\n");
        const res = await runProcess(
          chosenEngine.binaryPath,
          ["-c", pyScript, request.model, inputForWhisper, request.language ?? ""],
          timeoutMs,
          request.signal,
        );
        if (res.exitCode !== 0) {
          throw new AudioProcessingError(
            `faster-whisper failed (exit ${res.exitCode}): ${res.stderr.slice(0, 260)}`,
          );
        }
        const parsed = JSON.parse(res.stdout.trim()) as {
          language?: string;
          duration?: number;
          segments?: Array<{ start: number; end: number; text: string }>;
        };
        const segments: AudioTranscriptSegment[] = (parsed.segments ?? []).map((s, idx) => ({
          index: idx,
          startSeconds: s.start,
          endSeconds: s.end,
          timecode: formatAudioTimecode(s.start),
          text: s.text,
          confidence: null,
          incomplete: /\[inaudible\]/i.test(s.text),
        }));
        return {
          engine: "faster-whisper",
          model: request.model,
          language: parsed.language ?? request.language ?? null,
          durationSeconds: parsed.duration ?? durationSeconds,
          segments,
          transcriptText: segments.map((s) => `[${s.timecode}] ${s.text}`).join("\n"),
          partial: segments.some((s) => s.incomplete),
          warnings,
        };
      }

      // openai-whisper CLI fallback
      const args = [
        inputForWhisper,
        "--model",
        request.model,
        "--output_dir",
        tmpDir,
        "--output_format",
        "srt",
        ...(request.language ? ["--language", request.language] : []),
      ];
      const res = await runProcess(chosenEngine.binaryPath, args, timeoutMs, request.signal);
      if (res.exitCode !== 0) {
        throw new AudioProcessingError(
          `openai-whisper failed (exit ${res.exitCode}): ${res.stderr.slice(0, 260)}`,
        );
      }
      const srtCandidates = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".srt"));
      const raw = srtCandidates[0]
        ? fs.readFileSync(path.join(tmpDir, srtCandidates[0]), "utf8")
        : res.stdout;
      const segments = parseTranscriptToSegments(raw);
      return {
        engine: "openai-whisper",
        model: request.model,
        language: request.language ?? null,
        durationSeconds,
        segments,
        transcriptText: segments.map((s) => `[${s.timecode}] ${s.text}`).join("\n"),
        partial: segments.some((s) => s.incomplete),
        warnings,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
