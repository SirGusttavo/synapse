import crypto from "node:crypto";
import { z } from "zod";
import { ResearchError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  DiscoveredItemRecord,
  ResearchSourceRecord,
  ResearchTopicRecord,
  SourceStatus,
  SourceType,
} from "../../kernel/stage4-types.js";
import type { SqliteResearchRepository } from "../../storage/index.js";
import type { ResourceManager } from "../autonomy/index.js";
import { redactText } from "../security/index.js";
import { type FetchedSourceCandidate, SourceConnectorRegistry } from "./connectors.js";
import { canonicalizeUrl, computeContentHash } from "./parsers.js";

export const RegisterSourceInputSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    url: z.string().trim().min(1).max(1_000),
    category: z.string().trim().min(1).max(80).optional().default("general"),
    type: z.enum([
      "RSS",
      "ATOM",
      "OFFICIAL_DOCS",
      "TECH_BLOG",
      "GITHUB_REPO",
      "YOUTUBE_CHANNEL",
      "YOUTUBE_PLAYLIST",
      "URL",
      "USER_DOCUMENT",
    ]),
    pollIntervalMinutes: z.number().int().min(5).max(43_200).optional().default(60),
    config: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .strict();

export type RegisterSourceInput = z.input<typeof RegisterSourceInputSchema>;

export const RegisterTopicInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1_000).optional().default(""),
    keywords: z.array(z.string().trim().min(1).max(60)).min(1).max(30),
    knowledgeLevel: z
      .enum(["BEGINNER", "INTERMEDIATE", "ADVANCED"])
      .optional()
      .default("INTERMEDIATE"),
    objectives: z.array(z.string().trim().min(1).max(300)).max(20).optional().default([]),
    sourceIds: z.array(z.string().trim().min(1).max(128)).max(50).optional().default([]),
    priority: z.enum(["LOW", "MEDIUM", "HIGH"]).optional().default("MEDIUM"),
    pollIntervalMinutes: z.number().int().min(5).max(43_200).optional().default(60),
  })
  .strict();

export type RegisterTopicInput = z.input<typeof RegisterTopicInputSchema>;

export interface PollSourceOutcome {
  source: ResearchSourceRecord;
  discovered: DiscoveredItemRecord[];
  newCount: number;
  updatedCount: number;
  skippedIrrelevantCount: number;
  downloadBytes: number;
  warnings: string[];
  error: string | null;
}

export interface ResearchEngineOptions {
  repository: SqliteResearchRepository;
  resourceManager?: ResourceManager;
  connectorRegistry?: SourceConnectorRegistry;
  eventBus?: SynapseEventBus;
  fetchImpl?: typeof fetch;
  minRelevanceScore?: number;
}

function scoreCandidateAgainstTopics(
  candidate: FetchedSourceCandidate,
  topics: ResearchTopicRecord[],
  sourceId: string,
): { score: number; matchedTopicIds: string[] } {
  if (topics.length === 0) {
    return { score: 50, matchedTopicIds: [] };
  }
  const haystack = `${candidate.title} ${candidate.text.slice(0, 4_000)}`.toLowerCase();
  let bestScore = 0;
  const matchedTopicIds: string[] = [];

  for (const topic of topics) {
    if (topic.status !== "ACTIVE") continue;
    const isLinked = topic.sourceIds.length === 0 || topic.sourceIds.includes(sourceId);
    let topicScore = 0;
    let kwHits = 0;
    for (const kw of topic.keywords) {
      const needle = kw.toLowerCase();
      if (needle && haystack.includes(needle)) {
        kwHits += 1;
        topicScore += candidate.title.toLowerCase().includes(needle) ? 30 : 18;
      }
    }
    if (topic.name && haystack.includes(topic.name.toLowerCase())) {
      topicScore += 25;
    }
    if (isLinked && kwHits > 0) {
      topicScore += 15;
    }
    if (topic.priority === "HIGH" && topicScore > 0) topicScore += 10;
    if (topicScore >= 18) {
      matchedTopicIds.push(topic.id);
      bestScore = Math.max(bestScore, Math.min(100, topicScore));
    }
  }

  return { score: bestScore, matchedTopicIds };
}

export class ResearchEngine {
  public readonly connectors: SourceConnectorRegistry;
  private readonly minRelevanceScore: number;

  constructor(private readonly options: ResearchEngineOptions) {
    this.connectors = options.connectorRegistry ?? new SourceConnectorRegistry();
    this.minRelevanceScore = options.minRelevanceScore ?? 18;
  }

  public registerSource(input: RegisterSourceInput): ResearchSourceRecord {
    const parsed = RegisterSourceInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid research source definition", {
        details: { issues: parsed.error.issues },
      });
    }
    const d = parsed.data;
    if (d.type !== "USER_DOCUMENT") {
      try {
        const u = new URL(d.url);
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          throw new ValidationError(
            `Source URL must use http:// or https:// (got '${u.protocol}')`,
          );
        }
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        throw new ValidationError(`Invalid source URL: '${d.url}'`);
      }
    }

    const url = d.type === "USER_DOCUMENT" ? d.url : canonicalizeUrl(d.url);
    const existing = this.options.repository.findSourceByUrl(url);
    const now = new Date().toISOString();

    const record: ResearchSourceRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      name: d.name,
      url,
      category: d.category,
      type: d.type as SourceType,
      pollIntervalMinutes: d.pollIntervalMinutes,
      status: "ACTIVE",
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      config: d.config,
      errorHistory: existing?.errorHistory ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    return this.options.repository.saveSource(record);
  }

  public setSourceStatus(id: string, status: SourceStatus): ResearchSourceRecord {
    const existing = this.getSourceOrThrow(id);
    return this.options.repository.saveSource({
      ...existing,
      status,
      updatedAt: new Date().toISOString(),
    });
  }

  public getSourceOrThrow(id: string): ResearchSourceRecord {
    const found = this.options.repository.findSourceById(id);
    if (!found) {
      throw new ResearchError(`Research source '${id}' not found`);
    }
    return found;
  }

  public listSources(filter?: {
    status?: SourceStatus;
    type?: SourceType;
  }): ResearchSourceRecord[] {
    return this.options.repository.listSources(filter);
  }

  public deleteSource(id: string): boolean {
    return this.options.repository.deleteSource(id);
  }

  public registerTopic(input: RegisterTopicInput): ResearchTopicRecord {
    const parsed = RegisterTopicInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid research topic definition", {
        details: { issues: parsed.error.issues },
      });
    }
    const d = parsed.data;
    const now = new Date().toISOString();
    const record: ResearchTopicRecord = {
      id: crypto.randomUUID(),
      name: d.name,
      description: d.description,
      keywords: [...new Set(d.keywords.map((k) => k.trim()))],
      knowledgeLevel: d.knowledgeLevel,
      objectives: d.objectives,
      sourceIds: d.sourceIds,
      priority: d.priority,
      pollIntervalMinutes: d.pollIntervalMinutes,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    };
    return this.options.repository.saveTopic(record);
  }

  public listTopics(status?: "ACTIVE" | "PAUSED"): ResearchTopicRecord[] {
    return this.options.repository.listTopics(status);
  }

  public deleteTopic(id: string): boolean {
    return this.options.repository.deleteTopic(id);
  }

  public listDiscovered(filter?: {
    sourceId?: string;
    status?: DiscoveredItemRecord["status"];
    since?: string;
    limit?: number;
  }): DiscoveredItemRecord[] {
    return this.options.repository.listDiscovered(filter);
  }

  public async pollSource(
    sourceId: string,
    opts?: { signal?: AbortSignal; forceAll?: boolean },
  ): Promise<PollSourceOutcome> {
    const source = this.getSourceOrThrow(sourceId);
    const topics = this.options.repository.listTopics("ACTIVE");
    const startedMs = Date.now();
    const nowIso = new Date().toISOString();

    try {
      const connector = this.connectors.resolve(source.type);
      const fetched = await connector.fetchCandidates({
        source,
        resourceManager: this.options.resourceManager,
        fetchImpl: this.options.fetchImpl,
        signal: opts?.signal,
      });

      const discovered: DiscoveredItemRecord[] = [];
      let newCount = 0;
      let updatedCount = 0;
      let skippedIrrelevantCount = 0;

      for (const candidate of fetched.candidates) {
        const { score, matchedTopicIds } = scoreCandidateAgainstTopics(
          candidate,
          topics,
          source.id,
        );
        if (!opts?.forceAll && topics.length > 0 && score < this.minRelevanceScore) {
          skippedIrrelevantCount += 1;
          continue;
        }

        const sanitizedText = redactText(candidate.text);
        const contentHash = computeContentHash(
          `${candidate.title}\n${candidate.contentAccessMode}\n${sanitizedText}`,
        );

        const upsert = this.options.repository.upsertDiscovered({
          id: crypto.randomUUID(),
          sourceId: source.id,
          topicIds: matchedTopicIds,
          externalId: candidate.externalId,
          canonicalUrl: candidate.canonicalUrl,
          title: redactText(candidate.title),
          author: candidate.author ? redactText(candidate.author) : null,
          publishedAt: candidate.publishedAt,
          contentAccessMode: candidate.contentAccessMode,
          rawExcerpt: sanitizedText.slice(0, 6_000),
          contentHash,
          relevanceScore: score,
          status: "DISCOVERED",
          knowledgeItemId: null,
          metadata: candidate.metadata,
          discoveredAt: nowIso,
        });

        discovered.push(upsert.item);
        if (upsert.isNew) {
          newCount += 1;
          this.options.eventBus?.emit("research:discovered", upsert.item);
        } else if (upsert.contentChanged) {
          updatedCount += 1;
        }
      }

      const updatedSource = this.options.repository.saveSource({
        ...source,
        status: "ACTIVE",
        lastCheckedAt: nowIso,
        updatedAt: nowIso,
      });

      this.options.resourceManager?.recordUsage({
        category: "RESEARCH",
        durationMs: Date.now() - startedMs,
        downloadBytes: fetched.downloadBytes,
      });

      return {
        source: updatedSource,
        discovered,
        newCount,
        updatedCount,
        skippedIrrelevantCount,
        downloadBytes: fetched.downloadBytes,
        warnings: fetched.warnings,
        error: null,
      };
    } catch (err) {
      const errMsg = redactText(err instanceof Error ? err.message : String(err));
      const updatedSource = this.options.repository.saveSource({
        ...source,
        status: "ERROR",
        lastCheckedAt: nowIso,
        errorHistory: [...source.errorHistory, { at: nowIso, message: errMsg }].slice(-20),
        updatedAt: nowIso,
      });
      return {
        source: updatedSource,
        discovered: [],
        newCount: 0,
        updatedCount: 0,
        skippedIrrelevantCount: 0,
        downloadBytes: 0,
        warnings: [],
        error: errMsg,
      };
    }
  }

  public async pollActiveSources(opts?: {
    sourceIds?: string[];
    signal?: AbortSignal;
    forceAll?: boolean;
  }): Promise<PollSourceOutcome[]> {
    const sources = opts?.sourceIds?.length
      ? opts.sourceIds
          .map((id) => this.options.repository.findSourceById(id))
          .filter((s): s is ResearchSourceRecord => s !== null && s.status !== "PAUSED")
      : this.options.repository.listSources().filter((s) => s.status !== "PAUSED");

    const outcomes: PollSourceOutcome[] = [];
    for (const src of sources) {
      if (opts?.signal?.aborted) break;
      outcomes.push(
        await this.pollSource(src.id, { signal: opts?.signal, forceAll: opts?.forceAll }),
      );
    }
    return outcomes;
  }
}
