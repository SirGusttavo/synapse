import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContextBridge } from "../../src/modules/context-bridge/index.js";
import { KnowledgePipeline } from "../../src/modules/knowledge-pipeline/index.js";
import { MemoryStore } from "../../src/modules/memory-store/index.js";
import { ProjectRegistry } from "../../src/modules/project-registry/index.js";
import {
  HybridKnowledgeSearch,
  type IEmbeddingProvider,
  SqliteSemanticSearchAdapter,
} from "../../src/modules/semantic-knowledge/index.js";
import {
  SqliteKnowledgeRepository,
  SqliteMemoryRepository,
  SqliteProjectRepository,
  SqliteResearchRepository,
  SqliteSemanticRepository,
  SqliteWorkRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

/**
 * Deterministic semantic concept-vector test provider mapping related concepts into a shared
 * low-dimensional space so cross-vocabulary retrieval (e.g. "mais rápido" <-> "profiling/cache/SQL")
 * is verified reproducibly without external network calls.
 */
function createControlledEmbeddingProvider(state: {
  available: boolean;
  model: string;
  dimensions: number;
  embedCalls: number;
}): IEmbeddingProvider {
  return {
    id: "controlled-test-embeddings",
    async isAvailable() {
      return state.available;
    },
    async embed(texts: string[]) {
      state.embedCalls += 1;
      const vectors = texts.map((text) => {
        const lower = text.toLowerCase();
        const perfSignal =
          /r[aá]pido|fast|profil|cache|otimiz|sql|mem[oó]ria|concorr|complexidade|latency/.test(
            lower,
          )
            ? 1
            : 0.05;
        const secSignal = /seguran|auth|token|vault|policy|injection|rbac/.test(lower) ? 1 : 0.05;
        const aiSignal = /llm|ollama|embedding|whisper|agent|rag/.test(lower) ? 1 : 0.05;
        const base = [perfSignal, secSignal, aiSignal, 0.1];
        if (state.dimensions === 6) {
          return [...base, 0.2, 0.3];
        }
        return base;
      });
      return {
        vectors,
        providerId: "ollama-local",
        model: state.model,
        dimensions: state.dimensions,
      };
    },
  };
}

describe("Frente C — Semantic Embeddings, Hybrid FTS5+Vector Search & ContextBridge Integration", () => {
  it("indexes embeddings, deduplicates, detects incompatible models, retrieves semantically across vocabulary, falls back to FTS5 offline, and enforces project isolation", async () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-sem-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-sem-b-"));
    cleanups.push(() => fs.rmSync(tmpA, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(tmpB, { recursive: true, force: true }));

    const db = new SynapseDatabase(":memory:");
    cleanups.push(() => db.close());

    const researchRepo = new SqliteResearchRepository(db.db);
    const knowledgeRepo = new SqliteKnowledgeRepository(db.db);
    const semanticRepo = new SqliteSemanticRepository(db.db);

    const state = {
      available: true,
      model: "nomic-embed-text",
      dimensions: 4,
      embedCalls: 0,
    };
    const embedProvider = createControlledEmbeddingProvider(state);
    const semanticAdapter = new SqliteSemanticSearchAdapter({
      semanticRepository: semanticRepo,
      knowledgeRepository: knowledgeRepo,
      embeddingProvider: embedProvider,
    });
    const hybridSearch = new HybridKnowledgeSearch({
      knowledgeRepository: knowledgeRepo,
      semanticRepository: semanticRepo,
      semanticAdapter,
    });
    const pipeline = new KnowledgePipeline({
      knowledgeRepository: knowledgeRepo,
      researchRepository: researchRepo,
      semanticAdapter,
    });

    const projectRegistry = new ProjectRegistry({
      repository: new SqliteProjectRepository(db.db),
    });
    const projA = projectRegistry.registerProject({ name: "ProjA", rootPath: tmpA });
    const projB = projectRegistry.registerProject({ name: "ProjB", rootPath: tmpB });

    const now = new Date().toISOString();
    const srcId = crypto.randomUUID();
    researchRepo.saveSource({
      id: srcId,
      name: "Engineering Docs",
      type: "OFFICIAL_DOCS",
      category: "engineering",
      url: "https://docs.example.test",
      pollIntervalMinutes: 60,
      status: "ACTIVE",
      lastCheckedAt: now,
      config: {},
      errorHistory: [],
      createdAt: now,
      updatedAt: now,
    });

    const ingestDoc = async (
      idSuffix: string,
      title: string,
      text: string,
      projectId: string | null,
    ) => {
      const hash = crypto.createHash("sha256").update(text).digest("hex");
      const disc = {
        id: crypto.randomUUID(),
        sourceId: srcId,
        externalId: `doc-${idSuffix}`,
        canonicalUrl: `https://docs.example.test/${idSuffix}`,
        title,
        author: null,
        publishedAt: now,
        discoveredAt: now,
        contentHash: hash,
        contentAccessMode: "DOCUMENT_TEXT" as const,
        rawExcerpt: text,
        topicIds: [],
        relevanceScore: 90,
        status: "DISCOVERED" as const,
        knowledgeItemId: null,
        metadata: projectId ? { projectId } : {},
      };
      researchRepo.upsertDiscovered(disc);
      return pipeline.ingestDiscoveredItem(disc);
    };

    const perfDoc = await ingestDoc(
      "perf-guide",
      "Profiling, Cache & SQL Query Optimization",
      "Use CPU profiling, algorithmic complexity analysis, SQLite indexing, and memory caching to cut latency.",
      projA.id,
    );
    await ingestDoc(
      "sec-guide",
      "Zero-Trust Policy & Credential Vault",
      "Enforce policy checks, RBAC auth tokens, and OS credential vault encryption.",
      projA.id,
    );
    await ingestDoc(
      "projb-secret-perf",
      "ProjB Exclusive Caching Architecture",
      "Proprietary ProjB latency profiling and memory caching internals.",
      projB.id,
    );

    expect(state.embedCalls).toBe(3);

    // 1. Deduplication: re-indexing same unchanged item does NOT invoke embed() again
    await semanticAdapter.indexItem(perfDoc.item);
    expect(state.embedCalls).toBe(3);

    // 2. Semantic retrieval across different vocabulary ("Como tornar meu programa mais rápido?")
    const crossVocab = await hybridSearch.search({
      query: "Como tornar meu programa mais rápido?",
      projectId: projA.id,
      mode: "HYBRID",
    });
    expect(crossVocab.modeUsed).toBe("HYBRID");
    expect(crossVocab.hits.length).toBeGreaterThanOrEqual(1);
    expect(crossVocab.hits[0]?.item.id).toBe(perfDoc.item.id);
    expect(crossVocab.hits[0]?.semanticScore).toBeGreaterThan(0.9);
    expect(crossVocab.hits[0]?.matchReasons.some((r) => r.includes("Semantic similarity"))).toBe(
      true,
    );

    // 3. Strict project isolation: ProjB document NEVER appears in ProjA search
    expect(crossVocab.hits.some((h) => h.item.canonicalUrl.includes("projb-secret-perf"))).toBe(
      false,
    );

    // 4. ContextBridge integration with semantic references
    const contextBridge = new ContextBridge({
      projectRegistry,
      workRepository: new SqliteWorkRepository(db.db),
      memoryStore: new MemoryStore({ repository: new SqliteMemoryRepository(db.db) }),
      knowledgeRetriever: async ({ projectId, query, limit }) => {
        const res = await hybridSearch.search({ projectId, query, limit });
        return res.hits.map((h) => ({
          id: h.item.id,
          title: h.item.title,
          summary: h.item.extraction.summary,
          sourceUrl: h.item.canonicalUrl,
          accessMode: h.item.contentAccessMode,
          matchReasons: h.matchReasons,
        }));
      },
    });
    const ctx = await contextBridge.buildContextWithKnowledge({
      projectId: projA.id,
      query: "Como tornar meu programa mais rápido?",
    });
    expect(ctx.semanticReferences.length).toBeGreaterThanOrEqual(1);
    expect(ctx.systemInstruction).toContain("Relevant Knowledge Library");
    expect(ctx.systemInstruction).toContain("Profiling, Cache & SQL Query Optimization");

    // 5. Incompatible embedding model detection
    state.model = "bge-m3";
    state.dimensions = 6;
    await semanticAdapter.searchSemantic("profiling");
    const statusAfterModelChange = await semanticAdapter.getIndexStatus();
    expect(statusAfterModelChange.incompatibleCount).toBe(3);

    // Reindexing updates all vectors cleanly to the new model/dimensions
    const reindexed = await semanticAdapter.reindexAll();
    expect(reindexed.indexed).toBe(3);
    expect(reindexed.status.incompatibleCount).toBe(0);
    expect(reindexed.status.activeModel).toBe("bge-m3");
    expect(reindexed.status.activeDimensions).toBe(6);

    // 6. Graceful fallback to FTS_ONLY when embedding provider goes offline
    state.available = false;
    const offlineSearch = await hybridSearch.search({
      query: "SQLite indexing",
      projectId: projA.id,
      mode: "HYBRID",
    });
    expect(offlineSearch.modeUsed).toBe("FTS_ONLY");
    expect(offlineSearch.hits.length).toBeGreaterThanOrEqual(1);
    expect(offlineSearch.hits[0]?.item.id).toBe(perfDoc.item.id);
  });
});
