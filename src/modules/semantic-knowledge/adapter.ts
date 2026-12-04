import crypto from "node:crypto";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { KnowledgeItemRecord, KnowledgeSearchHit } from "../../kernel/stage4-types.js";
import type { EmbeddingVectorRecord, SemanticIndexStatus } from "../../kernel/stage5-types.js";
import type { SqliteKnowledgeRepository, SqliteSemanticRepository } from "../../storage/index.js";
import type { ISemanticSearchAdapter } from "../knowledge-pipeline/index.js";
import { computeL2Norm, cosineSimilarity, type IEmbeddingProvider } from "./embeddings.js";

function extractProjectId(item: KnowledgeItemRecord): string | null {
  const pid = item.metadata?.projectId;
  return typeof pid === "string" && pid.trim().length > 0 ? pid.trim() : null;
}

function buildEmbeddingText(item: KnowledgeItemRecord): string {
  return [
    item.title,
    item.extraction.mainSubject,
    item.extraction.summary,
    item.extraction.technologies.join(", "),
    item.extraction.concepts.join(", "),
    item.extraction.keyPoints.slice(0, 5).join(" "),
    item.rawTextExcerpt.slice(0, 1_500),
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 4_000);
}

export interface SqliteSemanticSearchAdapterOptions {
  semanticRepository: SqliteSemanticRepository;
  knowledgeRepository: SqliteKnowledgeRepository;
  embeddingProvider: IEmbeddingProvider;
  eventBus?: SynapseEventBus;
}

export interface SemanticSearchResultItem {
  item: KnowledgeItemRecord;
  similarity: number;
  model: string;
  dimensions: number;
}

/**
 * Local SQLite-backed implementation of ISemanticSearchAdapter.
 * Stores dense Float vectors in `knowledge_embeddings`, deduplicates by contentHash + model,
 * detects stale/incompatible vectors, enforces project isolation, and degrades gracefully when
 * local embedding providers are offline.
 */
export class SqliteSemanticSearchAdapter implements ISemanticSearchAdapter {
  public readonly id = "sqlite-local-semantic";

  constructor(private readonly options: SqliteSemanticSearchAdapterOptions) {}

  public async indexItem(
    item: KnowledgeItemRecord,
    opts?: { providerId?: string; model?: string; signal?: AbortSignal },
  ): Promise<void> {
    if (item.contentAccessMode === "INACCESSIBLE") {
      return;
    }

    const available = await this.options.embeddingProvider.isAvailable(opts?.signal);
    if (!available) {
      // Graceful non-blocking degradation: FTS5 continues working
      return;
    }

    const existing = this.options.semanticRepository.findByKnowledgeItemId(item.id);
    const cfg = this.options.semanticRepository.getConfig();
    const targetModel = opts?.model ?? cfg.activeModel;

    // Deduplication: skip if identical contentHash is already indexed with active model
    if (
      existing &&
      existing.status === "INDEXED" &&
      existing.contentHash === item.contentHash &&
      (!targetModel || existing.model === targetModel)
    ) {
      return;
    }

    const text = buildEmbeddingText(item);
    const batch = await this.options.embeddingProvider.embed([text], {
      providerId: opts?.providerId,
      model: opts?.model,
      signal: opts?.signal,
    });
    const vector = batch.vectors[0];
    if (!vector || vector.length === 0) return;

    // Detect model/dimension change across existing embeddings and flag incompatible ones
    if (
      (cfg.activeModel && cfg.activeModel !== batch.model) ||
      (cfg.activeDimensions && cfg.activeDimensions !== batch.dimensions)
    ) {
      this.options.semanticRepository.markIncompatible(batch.model, batch.dimensions);
    }

    const now = new Date().toISOString();
    const record: EmbeddingVectorRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      knowledgeItemId: item.id,
      projectId: extractProjectId(item),
      contentHash: item.contentHash,
      model: batch.model,
      providerId: batch.providerId,
      version: "1",
      dimensions: batch.dimensions,
      vector,
      norm: computeL2Norm(vector),
      status: "INDEXED",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.options.semanticRepository.upsertEmbedding(record);
    this.options.semanticRepository.saveConfig({
      activeProviderId: batch.providerId,
      activeModel: batch.model,
      activeDimensions: batch.dimensions,
    });
  }

  public async reindexAll(opts?: {
    projectId?: string;
    onlyMissingOrStale?: boolean;
    signal?: AbortSignal;
  }): Promise<{ indexed: number; skipped: number; failed: number; status: SemanticIndexStatus }> {
    this.options.semanticRepository.pruneOrphanedEmbeddings();
    const items = this.options.knowledgeRepository.listItems({ limit: 500 });
    const filtered = opts?.projectId
      ? items.filter((i) => {
          const pid = extractProjectId(i);
          return pid === null || pid === opts.projectId;
        })
      : items;

    let indexed = 0;
    let skipped = 0;
    let failed = 0;

    for (const item of filtered) {
      if (item.contentAccessMode === "INACCESSIBLE") {
        skipped += 1;
        continue;
      }
      const existing = this.options.semanticRepository.findByKnowledgeItemId(item.id);
      if (
        opts?.onlyMissingOrStale &&
        existing &&
        existing.status === "INDEXED" &&
        existing.contentHash === item.contentHash
      ) {
        skipped += 1;
        continue;
      }
      try {
        await this.indexItem(item, { signal: opts?.signal });
        const after = this.options.semanticRepository.findByKnowledgeItemId(item.id);
        if (after && after.status === "INDEXED" && after.contentHash === item.contentHash) {
          indexed += 1;
        } else {
          skipped += 1;
        }
      } catch {
        failed += 1;
      }
    }

    const status = await this.getIndexStatus(opts?.signal);
    this.options.eventBus?.emit("semantic:indexed", status);
    return { indexed, skipped, failed, status };
  }

  public removeItem(knowledgeItemId: string): boolean {
    return this.options.semanticRepository.deleteByKnowledgeItemId(knowledgeItemId);
  }

  public async searchSemantic(
    query: string,
    opts?: {
      limit?: number;
      projectId?: string | null;
      minSimilarity?: number;
      signal?: AbortSignal;
    },
  ): Promise<SemanticSearchResultItem[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];

    const available = await this.options.embeddingProvider.isAvailable(opts?.signal);
    if (!available) return [];

    const batch = await this.options.embeddingProvider.embed([cleanQuery], {
      signal: opts?.signal,
    });
    const queryVec = batch.vectors[0];
    if (!queryVec || queryVec.length === 0) return [];
    const queryNorm = computeL2Norm(queryVec);

    // Mark incompatible vectors automatically if active model/dimensions differ
    this.options.semanticRepository.markIncompatible(batch.model, batch.dimensions);

    const candidates = this.options.semanticRepository.listEmbeddings({
      projectId: opts?.projectId,
      status: "INDEXED",
      model: batch.model,
      dimensions: batch.dimensions,
    });

    const minSim = opts?.minSimilarity ?? 0.05;
    const scored: SemanticSearchResultItem[] = [];

    for (const emb of candidates) {
      // Strict project isolation guard
      if (opts?.projectId && emb.projectId && emb.projectId !== opts.projectId) {
        continue;
      }
      const sim = cosineSimilarity(queryVec, queryNorm, emb.vector, emb.norm);
      if (sim < minSim) continue;

      const item = this.options.knowledgeRepository.findById(emb.knowledgeItemId);
      if (!item) continue;
      if (item.contentHash !== emb.contentHash) {
        this.options.semanticRepository.markStaleByItemId(item.id);
      }

      scored.push({
        item,
        similarity: Math.round(sim * 10_000) / 10_000,
        model: emb.model,
        dimensions: emb.dimensions,
      });
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, opts?.limit ?? 25);
  }

  /**
   * Implements ISemanticSearchAdapter.search for KnowledgePipeline compatibility.
   */
  public async search(query: string, limit = 25): Promise<KnowledgeSearchHit[]> {
    const results = await this.searchSemantic(query, { limit });
    return results.map((r) => ({
      item: r.item,
      rank: r.similarity,
      snippet: r.item.extraction.summary.slice(0, 260),
      matchedTerms: r.item.extraction.concepts.slice(0, 5),
    }));
  }

  public async getIndexStatus(signal?: AbortSignal): Promise<SemanticIndexStatus> {
    const allItems = this.options.knowledgeRepository.listItems({ limit: 2_000 });
    const allEmbeddings = this.options.semanticRepository.listEmbeddings();
    const cfg = this.options.semanticRepository.getConfig();
    const providerAvailable = await this.options.embeddingProvider.isAvailable(signal);

    let indexedCount = 0;
    let staleCount = 0;
    let incompatibleCount = 0;
    let lastIndexedAt: string | null = null;

    const embByItem = new Map(allEmbeddings.map((e) => [e.knowledgeItemId, e]));
    for (const item of allItems) {
      const emb = embByItem.get(item.id);
      if (!emb) continue;
      if (!lastIndexedAt || emb.updatedAt > lastIndexedAt) {
        lastIndexedAt = emb.updatedAt;
      }
      if (emb.status === "INCOMPATIBLE") {
        incompatibleCount += 1;
      } else if (emb.status === "STALE" || emb.contentHash !== item.contentHash) {
        staleCount += 1;
      } else {
        indexedCount += 1;
      }
    }

    return {
      totalKnowledgeItems: allItems.length,
      indexedCount,
      staleCount,
      incompatibleCount,
      unindexedCount: Math.max(
        0,
        allItems.length - (indexedCount + staleCount + incompatibleCount),
      ),
      activeProviderId: cfg.activeProviderId,
      activeModel: cfg.activeModel,
      activeDimensions: cfg.activeDimensions,
      providerAvailable,
      weights: cfg.weights,
      lastIndexedAt,
    };
  }
}
