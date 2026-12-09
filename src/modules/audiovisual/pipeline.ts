import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AudioProcessingError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { ContentAccessMode } from "../../kernel/stage4-types.js";
import type {
  AudioContentAnalysis,
  AudioEnvironmentStatus,
  AudioMediaFormat,
  AudioTranscriptSegment,
  MediaAssetRecord,
  TimestampedChapter,
} from "../../kernel/stage5-types.js";
import type { SqliteMediaRepository, SqliteResearchRepository } from "../../storage/index.js";
import type { ProviderRouter } from "../agent-gateway/index.js";
import type { ResourceManager } from "../autonomy/index.js";
import { extractStructuredKnowledge, type KnowledgePipeline } from "../knowledge-pipeline/index.js";
import {
  hasReparsePointInPathChain,
  isPathWithinWorkspace,
  isSensitiveFilePath,
  redactText,
  resolveCanonicalPath,
} from "../security/index.js";
import type { AudioEnvironmentInspector } from "./environment.js";
import {
  formatAudioTimecode,
  type IAudioTranscriptionProvider,
  parseTranscriptToSegments,
  SUPPORTED_AUDIO_FORMATS,
} from "./transcription.js";

const LlmAudioAnalysisSchema = z
  .object({
    executiveSummary: z.string().min(10).max(1_200),
    detailedSummary: z.string().min(15).max(3_000),
    mainTopics: z.array(z.string().min(2).max(150)).min(1).max(12),
    comprehensionQuestions: z.array(z.string().min(5).max(300)).min(1).max(8),
    studySuggestions: z.array(z.string().min(5).max(300)).min(1).max(8),
    modelInterpretations: z.array(z.string().min(5).max(400)).max(10).default([]),
  })
  .strict();

export interface ProcessLocalMediaInput {
  filePath: string;
  title?: string;
  projectId?: string | null;
  sourceUrl?: string | null;
  model?: "tiny" | "base" | "small" | "medium" | "large-v3";
  language?: string;
  signal?: AbortSignal;
}

export interface ProcessTranscriptInput {
  title: string;
  transcript: string;
  sourceUrl?: string | null;
  projectId?: string | null;
  language?: string;
  origin?: "YOUTUBE_CAPTIONS" | "USER_TRANSCRIPT" | "AUTHORIZED_MEDIA";
  durationSeconds?: number | null;
}

export interface AudiovisualPipelineOptions {
  mediaRepository: SqliteMediaRepository;
  researchRepository: SqliteResearchRepository;
  knowledgePipeline: KnowledgePipeline;
  inspector: AudioEnvironmentInspector;
  transcriptionProvider: IAudioTranscriptionProvider;
  resourceManager?: ResourceManager;
  providerRouter?: ProviderRouter;
  eventBus?: SynapseEventBus;
  maxMediaBytes?: number;
  /** When configured, processLocalMediaFile enforces strict WorkspaceGuard containment. */
  workspaceDir?: string;
  resolveProjectRoot?: (projectId: string) => string;
}

function detectFormatFromPath(filePath: string): AudioMediaFormat {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
  if ((SUPPORTED_AUDIO_FORMATS as readonly string[]).includes(ext)) {
    return ext as AudioMediaFormat;
  }
  throw new ValidationError(
    `Unsupported media format '.${ext || "unknown"}'. Supported: ${SUPPORTED_AUDIO_FORMATS.join(", ")}`,
    { details: { filePath, ext } },
  );
}

function buildTimestampedChapters(
  segments: readonly AudioTranscriptSegment[],
): TimestampedChapter[] {
  if (segments.length === 0) return [];
  const step = Math.max(1, Math.ceil(segments.length / 6));
  const chapters: TimestampedChapter[] = [];
  for (let i = 0; i < segments.length; i += step) {
    const seg = segments[i];
    if (!seg) continue;
    const cleanText = redactText(seg.text).trim();
    const title = cleanText.length > 72 ? `${cleanText.slice(0, 69)}...` : cleanText;
    chapters.push({
      timecode: seg.timecode || formatAudioTimecode(seg.startSeconds),
      startSeconds: seg.startSeconds,
      title,
      summary: cleanText.slice(0, 220),
    });
  }
  return chapters;
}

/**
 * Audiovisual Intelligence Pipeline:
 * Validates media format & ResourceManager limits -> SHA-256 dedup -> Audio extraction & local Whisper
 * transcription (preserving real timestamps and incomplete-segment flags) -> Structured content analysis
 * (distinguishing transcript facts from model interpretations) -> KnowledgePipeline FTS5 ingestion.
 */
export class AudiovisualPipeline {
  private readonly maxMediaBytes: number;

  constructor(private readonly options: AudiovisualPipelineOptions) {
    this.maxMediaBytes = options.maxMediaBytes ?? 500 * 1024 * 1024; // 500 MB default
  }

  public getEnvironmentStatus(): AudioEnvironmentStatus {
    return this.options.inspector.inspect();
  }

  public listAssets(filter?: {
    projectId?: string;
    status?: MediaAssetRecord["status"];
    limit?: number;
  }): MediaAssetRecord[] {
    return this.options.mediaRepository.list(filter);
  }

  public getAsset(id: string): MediaAssetRecord | null {
    return this.options.mediaRepository.findById(id);
  }

  public searchTranscripts(query: string, limit = 20): MediaAssetRecord[] {
    return this.options.mediaRepository.searchTranscripts(query, limit);
  }

  private ensureAudioResearchSource(): string {
    const existing = this.options.researchRepository
      .listSources()
      .find((s) => s.name === "SYNAPSE Audio & Video Studio");
    if (existing) return existing.id;

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.options.researchRepository.saveSource({
      id,
      name: "SYNAPSE Audio & Video Studio",
      type: "USER_DOCUMENT",
      category: "audiovisual",
      url: "local://audiovisual-studio",
      pollIntervalMinutes: 1440,
      status: "ACTIVE",
      lastCheckedAt: now,
      config: { systemSource: true, area: "audiovisual" },
      errorHistory: [],
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  private async buildContentAnalysis(params: {
    title: string;
    canonicalUrl: string;
    accessMode: ContentAccessMode;
    segments: AudioTranscriptSegment[];
    transcriptText: string;
  }): Promise<AudioContentAnalysis> {
    const cleanTranscript = redactText(params.transcriptText);
    const chapters = buildTimestampedChapters(params.segments);
    const base = extractStructuredKnowledge({
      title: params.title,
      canonicalUrl: params.canonicalUrl,
      sourceType: "USER_DOCUMENT",
      contentAccessMode: params.accessMode,
      text: cleanTranscript,
      metadata: {
        timecodes: chapters.map((c) => ({ timecode: c.timecode, preview: c.title })),
      },
    });

    const deterministicAnalysis: AudioContentAnalysis = {
      executiveSummary: base.summary,
      detailedSummary:
        base.sourceFacts.length > 0 ? base.sourceFacts.join(" ").slice(0, 1_800) : base.summary,
      mainTopics: chapters.length > 0 ? chapters.map((c) => c.title) : base.concepts.slice(0, 6),
      technicalConcepts: base.concepts,
      technologies: base.technologies,
      examples: base.examples,
      practicalApplications: base.practicalApplications,
      keyTerms: [...new Set([...base.technologies, ...base.concepts])].slice(0, 12),
      comprehensionQuestions: base.concepts
        .slice(0, 3)
        .map((c) => `Como '${c}' se aplica ao contexto apresentado em "${params.title}"?`),
      studySuggestions:
        base.prerequisites.length > 0
          ? base.prerequisites.map((p) => `Revisar pré-requisito: ${p}`)
          : [`Praticar os conceitos principais de "${params.title}" em um projeto real.`],
      references: base.references,
      timestampedChapters: chapters,
      sourceFacts: base.sourceFacts,
      modelInterpretations: base.modelInterpretations,
      analyzerModel: "deterministic",
    };

    if (this.options.providerRouter && cleanTranscript.length >= 60) {
      const decision = await this.options.providerRouter.route("SUMMARIZATION");
      if (decision.strategy === "LOCAL_LLM") {
        try {
          const { data, result } = await this.options.providerRouter.invokeStructuredJson(
            {
              profile: "SUMMARIZATION",
              systemInstruction:
                "Analyze the provided real transcript into strict JSON. Never invent timestamps or facts not present in the transcript.",
              prompt: `Title: ${params.title}\nTranscript:\n${cleanTranscript.slice(0, 5_000)}\nReturn JSON: {executiveSummary, detailedSummary, mainTopics, comprehensionQuestions, studySuggestions, modelInterpretations}`,
              maxContextChars: 7_500,
            },
            LlmAudioAnalysisSchema,
          );
          return {
            ...deterministicAnalysis,
            executiveSummary: redactText(data.executiveSummary),
            detailedSummary: redactText(data.detailedSummary),
            mainTopics: data.mainTopics.map((t) => redactText(t)),
            comprehensionQuestions: data.comprehensionQuestions.map((q) => redactText(q)),
            studySuggestions: data.studySuggestions.map((s) => redactText(s)),
            modelInterpretations: [
              ...data.modelInterpretations.map((m) => redactText(m)),
              `Analyzed locally by ${result.decision.providerId}/${result.decision.model}.`,
            ],
            analyzerModel: `${result.decision.providerId}/${result.decision.model}`,
          };
        } catch {
          // keep deterministic analysis
        }
      }
    }

    return deterministicAnalysis;
  }

  /**
   * Processes a local audio or video file (MP3, WAV, MP4, WebM, M4A, OGG, FLAC) through
   * local Whisper transcription, structured analysis, and KnowledgePipeline ingestion.
   */
  public async processLocalMediaFile(input: ProcessLocalMediaInput): Promise<MediaAssetRecord> {
    const allowedRoot =
      input.projectId && this.options.resolveProjectRoot
        ? this.options.resolveProjectRoot(input.projectId)
        : this.options.workspaceDir;

    let resolvedPath: string;
    if (allowedRoot) {
      const candidate = path.isAbsolute(input.filePath)
        ? input.filePath
        : path.resolve(allowedRoot, input.filePath);
      if (
        !isPathWithinWorkspace(allowedRoot, candidate) ||
        hasReparsePointInPathChain(allowedRoot, candidate)
      ) {
        throw new PolicyDeniedError(
          `Media file path '${redactText(input.filePath)}' escapes the authorized workspace boundary`,
        );
      }
      resolvedPath = resolveCanonicalPath(candidate);
      if (!isPathWithinWorkspace(allowedRoot, resolvedPath)) {
        throw new PolicyDeniedError(
          `Canonical media file path escapes the authorized workspace boundary`,
        );
      }
      if (isSensitiveFilePath(resolvedPath)) {
        throw new PolicyDeniedError("Access to sensitive files via media pipeline is denied");
      }
    } else {
      resolvedPath = path.resolve(input.filePath);
    }

    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
      throw new ValidationError(`Media file not found: '${resolvedPath}'`);
    }

    const format = detectFormatFromPath(resolvedPath);
    const stat = fs.statSync(resolvedPath);
    if (stat.size === 0) {
      throw new ValidationError(`Media file is empty (0 bytes): '${resolvedPath}'`);
    }
    if (stat.size > this.maxMediaBytes) {
      throw new AudioProcessingError(
        `Media file (${stat.size} bytes) exceeds configured limit (${this.maxMediaBytes} bytes)`,
        { details: { sizeBytes: stat.size, maxMediaBytes: this.maxMediaBytes } },
      );
    }

    const releaseSlot = this.options.resourceManager?.acquireJobSlot();

    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(resolvedPath)).digest("hex");
    const existing = this.options.mediaRepository.findBySha256(sha256, input.projectId ?? null);
    if (existing && (existing.status === "COMPLETED" || existing.status === "PARTIAL")) {
      return existing;
    }

    const nowIso = new Date().toISOString();
    const model = input.model ?? "base";
    const asset: MediaAssetRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      projectId: input.projectId ?? null,
      title: redactText(
        input.title?.trim() || path.basename(resolvedPath, path.extname(resolvedPath)),
      ),
      sourceUrl: input.sourceUrl ?? `file://${resolvedPath.replace(/\\/g, "/")}`,
      filePath: resolvedPath,
      format,
      sha256,
      durationSeconds: null,
      language: input.language ?? null,
      engine: this.options.transcriptionProvider.engine,
      model,
      accessMode: "AUDIOVISUAL_PROCESSED",
      status: "TRANSCRIBING",
      segments: [],
      transcriptText: "",
      analysis: null,
      knowledgeItemId: null,
      provenance: {
        origin: "LOCAL_FILE",
        method: `local-transcription:${this.options.transcriptionProvider.id}`,
        engine: this.options.transcriptionProvider.engine,
        model,
        incompleteSegments: 0,
        notes: [],
      },
      error: null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    this.options.mediaRepository.upsert(asset);
    this.options.eventBus?.emit("media:updated", asset);

    const startedMs = Date.now();
    try {
      const tr = await this.options.transcriptionProvider.transcribe({
        filePath: resolvedPath,
        format,
        model,
        language: input.language,
        signal: input.signal,
      });

      const incompleteCount = tr.segments.filter((s) => s.incomplete).length;
      asset.engine = tr.engine;
      asset.model = tr.model;
      asset.language = tr.language;
      asset.durationSeconds = tr.durationSeconds;
      asset.segments = tr.segments;
      asset.transcriptText = redactText(tr.transcriptText);
      asset.status = "ANALYZING";
      asset.provenance = {
        origin: "LOCAL_FILE",
        method: `whisper-local:${tr.engine}`,
        engine: tr.engine,
        model: tr.model,
        incompleteSegments: incompleteCount,
        notes: tr.warnings,
      };
      asset.updatedAt = new Date().toISOString();
      this.options.mediaRepository.upsert(asset);

      const analysis = await this.buildContentAnalysis({
        title: asset.title,
        canonicalUrl: asset.sourceUrl ?? `local://media/${asset.id}`,
        accessMode: "AUDIOVISUAL_PROCESSED",
        segments: tr.segments,
        transcriptText: asset.transcriptText,
      });
      asset.analysis = analysis;

      // Ingest into KnowledgePipeline so it becomes searchable in FTS5 & Hybrid Search
      const sourceId = this.ensureAudioResearchSource();
      const discId = crypto.randomUUID();
      const now2 = new Date().toISOString();
      const discovered = {
        id: discId,
        sourceId,
        externalId: `media:${asset.sha256}`,
        canonicalUrl: asset.sourceUrl ?? `local://media/${asset.id}`,
        title: asset.title,
        author: null,
        publishedAt: now2,
        discoveredAt: now2,
        contentHash: asset.sha256,
        contentAccessMode: "AUDIOVISUAL_PROCESSED" as ContentAccessMode,
        rawExcerpt: asset.transcriptText.slice(0, 8_000),
        topicIds: [],
        relevanceScore: 85,
        status: "DISCOVERED" as const,
        knowledgeItemId: null,
        metadata: {
          mediaAssetId: asset.id,
          projectId: asset.projectId,
          language: asset.language,
          durationSeconds: asset.durationSeconds,
          timecodes: analysis.timestampedChapters.map((c) => ({
            timecode: c.timecode,
            preview: c.title,
          })),
          provenance: asset.provenance,
        },
      };
      this.options.researchRepository.upsertDiscovered(discovered);
      const ingested = await this.options.knowledgePipeline.ingestDiscoveredItem(discovered);

      asset.knowledgeItemId = ingested.item.id;
      asset.status = tr.partial || incompleteCount > 0 ? "PARTIAL" : "COMPLETED";
      asset.updatedAt = new Date().toISOString();
      this.options.mediaRepository.upsert(asset);
      this.options.eventBus?.emit("media:updated", asset);

      this.options.resourceManager?.recordUsage({
        category: "KNOWLEDGE",
        downloadBytes: stat.size,
        durationMs: Date.now() - startedMs,
      });

      return asset;
    } catch (error) {
      const cancelled = input.signal?.aborted ?? false;
      asset.status = cancelled ? "CANCELLED" : "FAILED";
      asset.error = redactText(error instanceof Error ? error.message : String(error));
      asset.updatedAt = new Date().toISOString();
      this.options.mediaRepository.upsert(asset);
      this.options.eventBus?.emit("media:updated", asset);
      if (error instanceof AudioProcessingError) throw error;
      throw new AudioProcessingError(asset.error, { cause: error });
    } finally {
      releaseSlot?.();
    }
  }

  /**
   * Processes an authorized caption/transcript (e.g., official YouTube captions or user-supplied transcript)
   * without claiming audiovisual decoding (`TRANSCRIPT_ANALYZED`), preserving real timestamps.
   */
  public async processAuthorizedTranscript(
    input: ProcessTranscriptInput,
  ): Promise<MediaAssetRecord> {
    const cleanText = redactText(input.transcript).trim();
    if (!cleanText) {
      throw new ValidationError("Transcript content cannot be empty");
    }
    const sha256 = crypto.createHash("sha256").update(cleanText).digest("hex");
    const existing = this.options.mediaRepository.findBySha256(sha256, input.projectId ?? null);
    if (existing && (existing.status === "COMPLETED" || existing.status === "PARTIAL")) {
      return existing;
    }

    const segments = parseTranscriptToSegments(cleanText);
    const incompleteCount = segments.filter((s) => s.incomplete).length;
    const nowIso = new Date().toISOString();
    const assetId = existing?.id ?? crypto.randomUUID();
    const canonicalUrl = input.sourceUrl ?? `local://transcript/${assetId}`;

    const analysis = await this.buildContentAnalysis({
      title: input.title,
      canonicalUrl,
      accessMode: "TRANSCRIPT_ANALYZED",
      segments,
      transcriptText: cleanText,
    });

    const sourceId = this.ensureAudioResearchSource();
    const discovered = {
      id: crypto.randomUUID(),
      sourceId,
      externalId: `transcript:${sha256}`,
      canonicalUrl,
      title: redactText(input.title),
      author: null,
      publishedAt: nowIso,
      discoveredAt: nowIso,
      contentHash: sha256,
      contentAccessMode: "TRANSCRIPT_ANALYZED" as ContentAccessMode,
      rawExcerpt: cleanText.slice(0, 8_000),
      topicIds: [],
      relevanceScore: 80,
      status: "DISCOVERED" as const,
      knowledgeItemId: null,
      metadata: {
        mediaAssetId: assetId,
        projectId: input.projectId ?? null,
        language: input.language ?? null,
        timecodes: analysis.timestampedChapters.map((c) => ({
          timecode: c.timecode,
          preview: c.title,
        })),
      },
    };
    this.options.researchRepository.upsertDiscovered(discovered);
    const ingested = await this.options.knowledgePipeline.ingestDiscoveredItem(discovered);

    const asset: MediaAssetRecord = {
      id: assetId,
      projectId: input.projectId ?? null,
      title: redactText(input.title),
      sourceUrl: input.sourceUrl ?? null,
      filePath: null,
      format: "transcript",
      sha256,
      durationSeconds: input.durationSeconds ?? null,
      language: input.language ?? null,
      engine: null,
      model: null,
      accessMode: "TRANSCRIPT_ANALYZED",
      status: incompleteCount > 0 ? "PARTIAL" : "COMPLETED",
      segments,
      transcriptText: cleanText,
      analysis,
      knowledgeItemId: ingested.item.id,
      provenance: {
        origin: input.origin ?? "USER_TRANSCRIPT",
        method: "transcript-analysis",
        engine: null,
        model: analysis.analyzerModel,
        incompleteSegments: incompleteCount,
        notes: [
          "Processed from accessible transcript/captions; video frames were not decoded audiovisually.",
        ],
      },
      error: null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    this.options.mediaRepository.upsert(asset);
    this.options.eventBus?.emit("media:updated", asset);
    return asset;
  }
}
