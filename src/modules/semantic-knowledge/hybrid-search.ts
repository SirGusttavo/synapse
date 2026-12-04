import type {
  ContentAccessMode,
  KnowledgeItemRecord,
  SourceType,
} from "../../kernel/stage4-types.js";
import type {
  HybridSearchHit,
  HybridSearchMode,
  HybridSearchWeights,
  SemanticIndexStatus,
} from "../../kernel/stage5-types.js";
import type { SqliteKnowledgeRepository, SqliteSemanticRepository } from "../../storage/index.js";
import type { SqliteSemanticSearchAdapter } from "./adapter.js";

export interface HybridSearchQuery {
  query: string;
  mode?: HybridSearchMode;
  projectId?: string | null;
  sourceType?: SourceType;
  accessMode?: ContentAccessMode;
  limit?: number;
  weights?: Partial<HybridSearchWeights>;
  signal?: AbortSignal;
}

export interface HybridKnowledgeSearchOptions {
  knowledgeRepository: SqliteKnowledgeRepository;
  semanticRepository: SqliteSemanticRepository;
  semanticAdapter: SqliteSemanticSearchAdapter;
}

function provenanceWeight(mode: ContentAccessMode): number {
  switch (mode) {
    case "DOCUMENT_TEXT":
      return 1.0;
    case "AUDIOVISUAL_PROCESSED":
      return 0.95;
    case "TRANSCRIPT_ANALYZED":
      return 0.9;
    case "METADATA_ONLY":
      return 0.55;
    case "INACCESSIBLE":
      return 0.1;
  }
}

function recencyWeight(isoDate: string): number {
  const ageDays = Math.max(0, (Date.now() - Date.parse(isoDate)) / 86_400_000);
  return Math.exp(-ageDays / 45);
}

function itemProjectId(item: KnowledgeItemRecord): string | null {
  const pid = item.metadata?.projectId;
  return typeof pid === "string" && pid.trim().length > 0 ? pid.trim() : null;
}

/**
 * Hybrid Retrieval Engine combining SQLite FTS5 BM25 + local SQLite cosine embeddings
 * + recency + project affinity + provenance honesty, with configurable weights, transparent
 * matchReasons, strict project isolation, and seamless fallback to FTS5 when embeddings are offline.
 */
export class HybridKnowledgeSearch {
  constructor(private readonly options: HybridKnowledgeSearchOptions) {}

  public getWeights(): HybridSearchWeights {
    return this.options.semanticRepository.getConfig().weights;
  }

  public updateWeights(patch: Partial<HybridSearchWeights>): HybridSearchWeights {
    const current = this.getWeights();
    return this.options.semanticRepository.saveConfig({
      weights: {
        ftsWeight: patch.ftsWeight ?? current.ftsWeight,
        semanticWeight: patch.semanticWeight ?? current.semanticWeight,
        recencyWeight: patch.recencyWeight ?? current.recencyWeight,
        projectAffinityWeight: patch.projectAffinityWeight ?? current.projectAffinityWeight,
        provenanceWeight: patch.provenanceWeight ?? current.provenanceWeight,
      },
    }).weights;
  }

  public getIndexStatus(signal?: AbortSignal): Promise<SemanticIndexStatus> {
    return this.options.semanticAdapter.getIndexStatus(signal);
  }

  public async search(input: HybridSearchQuery): Promise<{
    modeRequested: HybridSearchMode;
    modeUsed: HybridSearchMode;
    hits: HybridSearchHit[];
  }> {
    const cleanQuery = input.query.trim();
    const modeRequested: HybridSearchMode = input.mode ?? "HYBRID";
    if (!cleanQuery) {
      return { modeRequested, modeUsed: modeRequested, hits: [] };
    }

    const limit = input.limit ?? 20;
    const baseWeights = this.getWeights();
    const weights: HybridSearchWeights = {
      ftsWeight: input.weights?.ftsWeight ?? baseWeights.ftsWeight,
      semanticWeight: input.weights?.semanticWeight ?? baseWeights.semanticWeight,
      recencyWeight: input.weights?.recencyWeight ?? baseWeights.recencyWeight,
      projectAffinityWeight:
        input.weights?.projectAffinityWeight ?? baseWeights.projectAffinityWeight,
      provenanceWeight: input.weights?.provenanceWeight ?? baseWeights.provenanceWeight,
    };

    // 1. FTS5 retrieval (unless SEMANTIC_ONLY)
    const ftsHits =
      modeRequested === "SEMANTIC_ONLY"
        ? []
        : this.options.knowledgeRepository.searchFts(cleanQuery, Math.max(limit * 2, 40));

    // 2. Semantic retrieval (unless FTS_ONLY)
    const semanticHits =
      modeRequested === "FTS_ONLY"
        ? []
        : await this.options.semanticAdapter.searchSemantic(cleanQuery, {
            limit: Math.max(limit * 2, 40),
            projectId: input.projectId ?? undefined,
            signal: input.signal,
          });

    const modeUsed: HybridSearchMode =
      modeRequested === "HYBRID" && semanticHits.length === 0 ? "FTS_ONLY" : modeRequested;

    // Normalize FTS5 BM25 ranks (SQLite BM25 is negative where more negative = better, or rank order)
    const byId = new Map<
      string,
      {
        item: KnowledgeItemRecord;
        ftsScore: number;
        semanticScore: number;
        snippet: string;
        matchedTerms: string[];
        embeddingModel: string | null;
      }
    >();

    for (let i = 0; i < ftsHits.length; i += 1) {
      const hit = ftsHits[i];
      if (!hit) continue;
      // Smooth rank-based normalized score (1.0 -> 0.25)
      const normalizedFts = Math.max(0.2, 1 / (1 + i * 0.18));
      byId.set(hit.item.id, {
        item: hit.item,
        ftsScore: Math.round(normalizedFts * 1000) / 1000,
        semanticScore: 0,
        snippet: hit.matchedSnippet,
        matchedTerms: hit.item.extraction.concepts.slice(0, 5),
        embeddingModel: null,
      });
    }

    for (const sem of semanticHits) {
      const existing = byId.get(sem.item.id);
      const normSem = Math.max(0, Math.min(1, sem.similarity));
      if (existing) {
        existing.semanticScore = Math.round(normSem * 1000) / 1000;
        existing.embeddingModel = sem.model;
      } else {
        byId.set(sem.item.id, {
          item: sem.item,
          ftsScore: 0,
          semanticScore: Math.round(normSem * 1000) / 1000,
          snippet: sem.item.extraction.summary.slice(0, 260),
          matchedTerms: sem.item.extraction.concepts.slice(0, 5),
          embeddingModel: sem.model,
        });
      }
    }

    const effectiveFtsW = modeUsed === "SEMANTIC_ONLY" ? 0 : weights.ftsWeight;
    const effectiveSemW = modeUsed === "FTS_ONLY" ? 0 : weights.semanticWeight;
    const totalW =
      effectiveFtsW +
        effectiveSemW +
        weights.recencyWeight +
        weights.projectAffinityWeight +
        weights.provenanceWeight || 1;

    const results: HybridSearchHit[] = [];

    for (const entry of byId.values()) {
      const pid = itemProjectId(entry.item);
      // Strict project isolation: never leak another project's private item
      if (input.projectId && pid && pid !== input.projectId) {
        continue;
      }
      if (input.sourceType && entry.item.sourceType !== input.sourceType) {
        continue;
      }
      if (input.accessMode && entry.item.contentAccessMode !== input.accessMode) {
        continue;
      }

      const recency = Math.round(recencyWeight(entry.item.updatedAt) * 1000) / 1000;
      const projAff = input.projectId ? (pid === input.projectId ? 1.0 : 0.4) : 0.5;
      const prov = provenanceWeight(entry.item.contentAccessMode);

      const weighted =
        (entry.ftsScore * effectiveFtsW +
          entry.semanticScore * effectiveSemW +
          recency * weights.recencyWeight +
          projAff * weights.projectAffinityWeight +
          prov * weights.provenanceWeight) /
        totalW;

      const reasons: string[] = [];
      if (entry.ftsScore > 0) {
        reasons.push(`SQLite FTS5 textual match (${Math.round(entry.ftsScore * 100)}%)`);
      }
      if (entry.semanticScore > 0) {
        reasons.push(
          `Semantic similarity ${Math.round(entry.semanticScore * 100)}% (${entry.embeddingModel ?? "local-embedding"})`,
        );
      }
      if (input.projectId && pid === input.projectId) {
        reasons.push("Project-scoped knowledge match");
      }
      reasons.push(`Provenance: ${entry.item.contentAccessMode}`);

      results.push({
        item: entry.item,
        finalScore: Math.round(weighted * 10_000) / 10_000,
        ftsScore: entry.ftsScore,
        semanticScore: entry.semanticScore,
        recencyScore: recency,
        projectAffinityScore: projAff,
        provenanceScore: prov,
        snippet: entry.snippet,
        matchedTerms: entry.matchedTerms,
        matchReasons: reasons,
        embeddingModel: entry.embeddingModel,
        modeUsed,
      });
    }

    results.sort((a, b) => b.finalScore - a.finalScore);
    return {
      modeRequested,
      modeUsed,
      hits: results.slice(0, limit),
    };
  }
}
