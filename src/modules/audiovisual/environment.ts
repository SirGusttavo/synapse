import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  AudioEnvironmentStatus,
  WhisperEngineKind,
  WhisperModelSpec,
} from "../../kernel/stage5-types.js";

export const WHISPER_MODEL_CATALOG: readonly Omit<
  WhisperModelSpec,
  "installed" | "localPath" | "downloadState"
>[] = [
  {
    id: "tiny",
    displayName: "Whisper Tiny",
    approximateSizeMb: 75,
    estimatedRamMb: 1_000,
    estimatedVramMb: 1_000,
    languages: "Multilingual (99 languages)",
  },
  {
    id: "base",
    displayName: "Whisper Base",
    approximateSizeMb: 142,
    estimatedRamMb: 1_200,
    estimatedVramMb: 1_000,
    languages: "Multilingual (99 languages)",
  },
  {
    id: "small",
    displayName: "Whisper Small",
    approximateSizeMb: 466,
    estimatedRamMb: 2_200,
    estimatedVramMb: 2_000,
    languages: "Multilingual (99 languages)",
  },
  {
    id: "medium",
    displayName: "Whisper Medium",
    approximateSizeMb: 1_500,
    estimatedRamMb: 5_000,
    estimatedVramMb: 5_000,
    languages: "Multilingual (99 languages)",
  },
  {
    id: "large-v3",
    displayName: "Whisper Large v3",
    approximateSizeMb: 2_950,
    estimatedRamMb: 10_000,
    estimatedVramMb: 10_000,
    languages: "Multilingual (99 languages, highest accuracy)",
  },
];

function locateBinary(candidates: readonly string[]): string | null {
  const isWin = process.platform === "win32";
  const finder = isWin ? "where.exe" : "which";
  for (const name of candidates) {
    if (path.isAbsolute(name) && fs.existsSync(name)) {
      return name;
    }
    const res = spawnSync(finder, [name], {
      shell: false,
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0 && fs.existsSync(s));
      if (first) return first;
    }
  }
  return null;
}

function checkPythonModule(pythonPath: string, moduleName: string): boolean {
  const res = spawnSync(pythonPath, ["-c", `import ${moduleName}`], {
    shell: false,
    encoding: "utf8",
    timeout: 4_000,
    windowsHide: true,
  });
  return res.status === 0;
}

export interface AudioEnvironmentInspectorOptions {
  modelsDir: string;
  customBinaryLocator?: (candidates: readonly string[]) => string | null;
  customPythonModuleChecker?: (pythonPath: string, moduleName: string) => boolean;
}

/**
 * Inspects local Windows/POSIX binaries (ffmpeg, ffprobe, whisper.cpp, faster-whisper, openai-whisper)
 * and locally cached Whisper model weights without ever auto-downloading large models.
 */
export class AudioEnvironmentInspector {
  private readonly modelsDir: string;
  private readonly findBin: (candidates: readonly string[]) => string | null;
  private readonly checkPyMod: (pythonPath: string, moduleName: string) => boolean;
  private cached: { at: number; status: AudioEnvironmentStatus } | null = null;

  constructor(options: AudioEnvironmentInspectorOptions) {
    this.modelsDir = options.modelsDir;
    this.findBin = options.customBinaryLocator ?? locateBinary;
    this.checkPyMod = options.customPythonModuleChecker ?? checkPythonModule;
  }

  public inspect(forceRefresh = false): AudioEnvironmentStatus {
    if (!forceRefresh && this.cached && Date.now() - this.cached.at < 15_000) {
      return this.cached.status;
    }
    const ffmpegPath = this.findBin(
      [process.env.SYNAPSE_FFMPEG_PATH, "ffmpeg"].filter((v): v is string => Boolean(v)),
    );
    const ffprobePath = this.findBin(
      [process.env.SYNAPSE_FFPROBE_PATH, "ffprobe"].filter((v): v is string => Boolean(v)),
    );
    const whisperCppPath = this.findBin(
      [process.env.SYNAPSE_WHISPER_CPP_PATH, "whisper-cli", "whisper-cpp"].filter(
        (v): v is string => Boolean(v),
      ),
    );
    const openaiWhisperPath = this.findBin(
      [process.env.SYNAPSE_WHISPER_PATH, "whisper"].filter((v): v is string => Boolean(v)),
    );
    const pythonPath = this.findBin(["python", "python3"]);
    const hasFasterWhisper = pythonPath ? this.checkPyMod(pythonPath, "faster_whisper") : false;

    const availableEngines: Array<{
      engine: WhisperEngineKind;
      installed: boolean;
      binaryPath: string | null;
      notes: string;
    }> = [
      {
        engine: "whisper.cpp",
        installed: Boolean(whisperCppPath),
        binaryPath: whisperCppPath,
        notes: whisperCppPath
          ? "Native C++ inference (recommended on Windows CPU/GPU; low RAM footprint)."
          : "Not installed. Install whisper.cpp (whisper-cli) or set SYNAPSE_WHISPER_CPP_PATH.",
      },
      {
        engine: "faster-whisper",
        installed: hasFasterWhisper,
        binaryPath: hasFasterWhisper ? pythonPath : null,
        notes: hasFasterWhisper
          ? "CTranslate2 Python engine available (fast quantized CPU/CUDA inference)."
          : "Python faster_whisper package not detected.",
      },
      {
        engine: "openai-whisper",
        installed: Boolean(openaiWhisperPath),
        binaryPath: openaiWhisperPath,
        notes: openaiWhisperPath
          ? "OpenAI Whisper CLI detected."
          : "Not installed. Optional fallback engine.",
      },
    ];

    const models: WhisperModelSpec[] = WHISPER_MODEL_CATALOG.map((spec) => {
      const candidates = [
        path.join(this.modelsDir, `ggml-${spec.id}.bin`),
        path.join(this.modelsDir, `${spec.id}.pt`),
        path.join(this.modelsDir, `faster-whisper-${spec.id}`),
      ];
      const existing = candidates.find((p) => fs.existsSync(p)) ?? null;
      return {
        ...spec,
        installed: existing !== null,
        localPath: existing,
        downloadState: existing !== null ? "INSTALLED" : "NOT_INSTALLED",
      };
    });

    const anyEngine = availableEngines.some((e) => e.installed);
    const limitations: string[] = [];
    if (!ffmpegPath) {
      limitations.push(
        "FFmpeg not found on PATH: video-to-audio extraction (MP4/WebM) and long-file segmentation require FFmpeg.",
      );
    }
    if (!anyEngine) {
      limitations.push(
        "No local Whisper engine (whisper.cpp, faster-whisper, or openai-whisper) detected. Local audio transcription requires installing one engine; transcript/caption analysis remains available.",
      );
    }
    if (models.every((m) => !m.installed)) {
      limitations.push(
        `No local Whisper model weights found in '${this.modelsDir}'. Models are never auto-downloaded silently.`,
      );
    }

    const status: AudioEnvironmentStatus = {
      checkedAt: new Date().toISOString(),
      ffmpegInstalled: Boolean(ffmpegPath),
      ffmpegPath,
      ffprobeInstalled: Boolean(ffprobePath),
      ffprobePath,
      availableEngines,
      models,
      readyForLocalTranscription: anyEngine,
      limitations,
    };
    this.cached = { at: Date.now(), status };
    return status;
  }
}
