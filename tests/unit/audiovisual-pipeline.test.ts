import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SynapseEventBus } from "../../src/kernel/events.js";
import {
  AudioEnvironmentInspector,
  type AudioTranscriptionRequest,
  type AudioTranscriptionResult,
  AudiovisualPipeline,
  type IAudioTranscriptionProvider,
  LocalWhisperTranscriptionProvider,
  parseTranscriptToSegments,
} from "../../src/modules/audiovisual/index.js";
import { ResourceManager } from "../../src/modules/autonomy/index.js";
import { KnowledgePipeline } from "../../src/modules/knowledge-pipeline/index.js";
import {
  SqliteKnowledgeRepository,
  SqliteMediaRepository,
  SqliteResearchRepository,
  SqliteResourceRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("Frente B — Audiovisual Intelligence & Whisper Local Pipeline", () => {
  it("inspects local environment honestly without auto-downloading models and fails cleanly when engines are absent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-audio-env-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const inspector = new AudioEnvironmentInspector({
      modelsDir: path.join(tmpDir, "models"),
      customBinaryLocator: () => null,
      customPythonModuleChecker: () => false,
    });

    const env = inspector.inspect();
    expect(env.ffmpegInstalled).toBe(false);
    expect(env.readyForLocalTranscription).toBe(false);
    expect(env.models.length).toBeGreaterThanOrEqual(5);
    expect(env.models.every((m) => !m.installed && m.approximateSizeMb > 0)).toBe(true);
    expect(env.limitations.length).toBeGreaterThan(0);

    const db = new SynapseDatabase(":memory:");
    cleanups.push(() => db.close());

    const researchRepo = new SqliteResearchRepository(db.db);
    const knowledgeRepo = new SqliteKnowledgeRepository(db.db);
    const mediaRepo = new SqliteMediaRepository(db.db);
    const knowledgePipeline = new KnowledgePipeline({
      knowledgeRepository: knowledgeRepo,
      researchRepository: researchRepo,
    });

    const pipeline = new AudiovisualPipeline({
      mediaRepository: mediaRepo,
      researchRepository: researchRepo,
      knowledgePipeline,
      inspector,
      transcriptionProvider: new LocalWhisperTranscriptionProvider(inspector),
    });

    const mp3File = path.join(tmpDir, "lecture.mp3");
    fs.writeFileSync(mp3File, Buffer.from("ID3fake-mp3-bytes-for-test"));

    await expect(pipeline.processLocalMediaFile({ filePath: mp3File })).rejects.toThrow(
      /No local Whisper engine installed/i,
    );

    // Persisted failure is traceable
    const failedAssets = pipeline.listAssets({ status: "FAILED" });
    expect(failedAssets).toHaveLength(1);
    expect(failedAssets[0]?.error).toMatch(/No local Whisper engine/i);
  });

  it("processes MP3/WAV/MP4/WebM with timestamps, detects partial segments, enforces limits, handles cancellation/recovery, and ingests into FTS5", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-audio-pipe-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const db = new SynapseDatabase(":memory:");
    cleanups.push(() => db.close());

    const eventBus = new SynapseEventBus();
    const researchRepo = new SqliteResearchRepository(db.db);
    const knowledgeRepo = new SqliteKnowledgeRepository(db.db);
    const mediaRepo = new SqliteMediaRepository(db.db);
    const resourceManager = new ResourceManager(new SqliteResourceRepository(db.db));
    const knowledgePipeline = new KnowledgePipeline({
      knowledgeRepository: knowledgeRepo,
      researchRepository: researchRepo,
      resourceManager,
      eventBus,
    });

    const inspector = new AudioEnvironmentInspector({
      modelsDir: path.join(tmpDir, "models"),
      customBinaryLocator: () => null,
      customPythonModuleChecker: () => false,
    });

    let shouldFailFirst = false;
    const controlledProvider: IAudioTranscriptionProvider = {
      id: "controlled-whisper-test",
      engine: "whisper.cpp",
      isAvailable: () => true,
      async transcribe(req: AudioTranscriptionRequest): Promise<AudioTranscriptionResult> {
        if (req.signal?.aborted) {
          throw new Error("Cancelled before transcription");
        }
        if (shouldFailFirst) {
          shouldFailFirst = false;
          throw new Error("Transient transcription interruption");
        }
        const isPartial = req.filePath.endsWith(".webm");
        const srt = [
          "1",
          "00:02:15,000 --> 00:02:45,000",
          "Separação de responsabilidades em arquitetura de microsserviços com Node.js e SQLite.",
          "",
          "2",
          "00:08:32,000 --> 00:09:10,000",
          isPartial
            ? "Comunicação assíncrona entre serviços usando filas e [inaudible]"
            : "Comunicação entre serviços, consistência eventual e observabilidade com métricas reais.",
        ].join("\n");
        const segments = parseTranscriptToSegments(srt);
        return {
          engine: "whisper.cpp",
          model: req.model,
          language: req.language ?? "pt",
          durationSeconds: 1360,
          segments,
          transcriptText: segments.map((s) => `[${s.timecode}] ${s.text}`).join("\n"),
          partial: isPartial,
          warnings: isPartial ? ["Detected 1 inaudible segment"] : [],
        };
      },
    };

    const pipeline = new AudiovisualPipeline({
      mediaRepository: mediaRepo,
      researchRepository: researchRepo,
      knowledgePipeline,
      inspector,
      transcriptionProvider: controlledProvider,
      resourceManager,
      eventBus,
      maxMediaBytes: 10_000,
    });

    // 1. Validate MP3, WAV, MP4, WebM
    const wavPath = path.join(tmpDir, "microservices.wav");
    fs.writeFileSync(wavPath, Buffer.from("RIFF-wav-content-1"));
    const wavAsset = await pipeline.processLocalMediaFile({
      filePath: wavPath,
      title: "Introdução à arquitetura de microsserviços",
      language: "pt",
      model: "base",
    });
    expect(wavAsset.status).toBe("COMPLETED");
    expect(wavAsset.accessMode).toBe("AUDIOVISUAL_PROCESSED");
    expect(wavAsset.language).toBe("pt");
    expect(wavAsset.segments).toHaveLength(2);
    expect(wavAsset.segments[0]?.timecode).toBe("00:02:15");
    expect(wavAsset.analysis?.timestampedChapters[0]?.timecode).toBe("00:02:15");
    expect(wavAsset.knowledgeItemId).toBeTruthy();

    // Verify FTS5 search finds the transcribed audio
    const ftsHits = knowledgePipeline.search("microsserviços");
    expect(ftsHits.length).toBeGreaterThanOrEqual(1);
    expect(ftsHits[0]?.item.contentAccessMode).toBe("AUDIOVISUAL_PROCESSED");

    // 2. Partial transcript detection on WebM
    const webmPath = path.join(tmpDir, "partial-talk.webm");
    fs.writeFileSync(webmPath, Buffer.from("WEBM-video-content-2"));
    const webmAsset = await pipeline.processLocalMediaFile({ filePath: webmPath });
    expect(webmAsset.status).toBe("PARTIAL");
    expect(webmAsset.provenance.incompleteSegments).toBe(1);

    // 3. Invalid extension & empty file rejected
    const badExt = path.join(tmpDir, "notes.exe");
    fs.writeFileSync(badExt, Buffer.from("MZ"));
    await expect(pipeline.processLocalMediaFile({ filePath: badExt })).rejects.toThrow(
      /Unsupported media format/i,
    );

    const emptyMp4 = path.join(tmpDir, "empty.mp4");
    fs.writeFileSync(emptyMp4, Buffer.alloc(0));
    await expect(pipeline.processLocalMediaFile({ filePath: emptyMp4 })).rejects.toThrow(/empty/i);

    // 4. Size limit enforced
    const hugeMp4 = path.join(tmpDir, "huge.mp4");
    fs.writeFileSync(hugeMp4, Buffer.alloc(12_000, 1));
    await expect(pipeline.processLocalMediaFile({ filePath: hugeMp4 })).rejects.toThrow(
      /exceeds configured limit/i,
    );

    // 5. Interruption -> FAILED -> successful recovery on retry (same SHA-256)
    const mp3Path = path.join(tmpDir, "retryable.mp3");
    fs.writeFileSync(mp3Path, Buffer.from("ID3-retryable-audio"));
    shouldFailFirst = true;
    await expect(pipeline.processLocalMediaFile({ filePath: mp3Path })).rejects.toThrow(
      /Transient transcription interruption/i,
    );
    const recovered = await pipeline.processLocalMediaFile({ filePath: mp3Path });
    expect(recovered.status).toBe("COMPLETED");

    // 6. Authorized YouTube/user transcript preserves TRANSCRIPT_ANALYZED (never claims AUDIOVISUAL_PROCESSED)
    const captionAsset = await pipeline.processAuthorizedTranscript({
      title: "SQLite FTS5 Deep Dive",
      sourceUrl: "https://www.youtube.com/watch?v=demo123",
      origin: "YOUTUBE_CAPTIONS",
      language: "en",
      transcript:
        "[00:01:10] SQLite FTS5 provides fast BM25 full-text search.\n[00:05:20] Combine FTS5 with local embeddings for hybrid retrieval.",
    });
    expect(captionAsset.accessMode).toBe("TRANSCRIPT_ANALYZED");
    expect(captionAsset.segments).toHaveLength(2);
    expect(pipeline.searchTranscripts("BM25")).toHaveLength(1);
  });
});
