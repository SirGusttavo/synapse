import type { DatabaseSync } from "node:sqlite";
import type {
  EmbeddingStatus,
  EmbeddingVectorRecord,
  HybridSearchWeights,
} from "../../kernel/stage5-types.js";

export const DEFAULT_HYBRID_WEIGHTS: HybridSearchWeights = {
  ftsWeight: 0.45,
  semanticWeight: 0.35,
  recencyWeight: 0.08,
  projectAffinityWeight: 0.07,
  provenanceWeight: 0.05,
};

interface EmbeddingRow {
  id: string;
  knowledge_item_id: string;
  project_id: string | null;
  content_hash: string;
  model: string;
  provider_id: string;
  version: string;
  dimensions: number;
  vector_json: string;
  norm: number;
  status: string;
  created_at: string;
  updated_at: string;
}

interface SemanticConfigRow {
  id: string;
  weights_json: string;
  active_provider_id: string | null;
  active_model: string | null;
  active_dimensions: number | null;
  updated_at: string;
}

export interface PersistedSemanticConfig {
  weights: HybridSearchWeights;
  activeProviderId: string | null;
  activeModel: string | null;
  activeDimensions: number | null;
  updatedAt: string;
}

export class SqliteSemanticRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsertEmbedding(record: EmbeddingVectorRecord): void {
    this.db
      .prepare(
        `INSERT INTO knowledge_embeddings (
          id, knowledge_item_id, project_id, content_hash, model, provider_id,
          version, dimensions, vector_json, norm, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(knowledge_item_id) DO UPDATE SET
          project_id = excluded.project_id,
          content_hash = excluded.content_hash,
          model = excluded.model,
          provider_id = excluded.provider_id,
          version = excluded.version,
          dimensions = excluded.dimensions,
          vector_json = excluded.vector_json,
          norm = excluded.norm,
          status = excluded.status,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.knowledgeItemId,
        record.projectId,
        record.contentHash,
        record.model,
        record.providerId,
        record.version,
        record.dimensions,
        JSON.stringify(record.vector),
        record.norm,
        record.status,
        record.createdAt,
        record.updatedAt,
      );
  }

  public findByKnowledgeItemId(knowledgeItemId: string): EmbeddingVectorRecord | null {
    const row = this.db
      .prepare("SELECT * FROM knowledge_embeddings WHERE knowledge_item_id = ?")
      .get(knowledgeItemId) as unknown as EmbeddingRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listEmbeddings(filter?: {
    projectId?: string | null;
    status?: EmbeddingStatus;
    model?: string;
    dimensions?: number;
  }): EmbeddingVectorRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.projectId !== undefined) {
      if (filter.projectId === null) {
        clauses.push("project_id IS NULL");
      } else {
        clauses.push("(project_id = ? OR project_id IS NULL)");
        params.push(filter.projectId);
      }
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.model) {
      clauses.push("model = ?");
      params.push(filter.model);
    }
    if (filter?.dimensions !== undefined) {
      clauses.push("dimensions = ?");
      params.push(filter.dimensions);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_embeddings ${where} ORDER BY updated_at DESC`)
      .all(...params) as unknown as EmbeddingRow[];
    return rows.map((r) => this.mapRow(r));
  }

  public markIncompatible(activeModel: string, activeDimensions: number): number {
    const res = this.db
      .prepare(
        `UPDATE knowledge_embeddings
         SET status = 'INCOMPATIBLE', updated_at = ?
         WHERE (model != ? OR dimensions != ?) AND status != 'INCOMPATIBLE'`,
      )
      .run(new Date().toISOString(), activeModel, activeDimensions);
    return Number(res.changes);
  }

  public markStaleByItemId(knowledgeItemId: string): void {
    this.db
      .prepare(
        "UPDATE knowledge_embeddings SET status = 'STALE', updated_at = ? WHERE knowledge_item_id = ?",
      )
      .run(new Date().toISOString(), knowledgeItemId);
  }

  public deleteByKnowledgeItemId(knowledgeItemId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM knowledge_embeddings WHERE knowledge_item_id = ?")
      .run(knowledgeItemId);
    return Number(res.changes) > 0;
  }

  public pruneOrphanedEmbeddings(): number {
    const res = this.db
      .prepare(
        `DELETE FROM knowledge_embeddings
         WHERE knowledge_item_id NOT IN (SELECT id FROM knowledge_items)`,
      )
      .run();
    return Number(res.changes);
  }

  public getConfig(): PersistedSemanticConfig {
    const row = this.db
      .prepare("SELECT * FROM semantic_search_config WHERE id = 'default'")
      .get() as unknown as SemanticConfigRow | undefined;
    if (!row) {
      return {
        weights: { ...DEFAULT_HYBRID_WEIGHTS },
        activeProviderId: null,
        activeModel: null,
        activeDimensions: null,
        updatedAt: new Date(0).toISOString(),
      };
    }
    let weights = { ...DEFAULT_HYBRID_WEIGHTS };
    try {
      weights = {
        ...DEFAULT_HYBRID_WEIGHTS,
        ...(JSON.parse(row.weights_json) as Partial<HybridSearchWeights>),
      };
    } catch {
      // keep defaults
    }
    return {
      weights,
      activeProviderId: row.active_provider_id,
      activeModel: row.active_model,
      activeDimensions: row.active_dimensions,
      updatedAt: row.updated_at,
    };
  }

  public saveConfig(config: Partial<PersistedSemanticConfig>): PersistedSemanticConfig {
    const current = this.getConfig();
    const merged: PersistedSemanticConfig = {
      weights: config.weights ? { ...current.weights, ...config.weights } : current.weights,
      activeProviderId:
        config.activeProviderId !== undefined ? config.activeProviderId : current.activeProviderId,
      activeModel: config.activeModel !== undefined ? config.activeModel : current.activeModel,
      activeDimensions:
        config.activeDimensions !== undefined ? config.activeDimensions : current.activeDimensions,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO semantic_search_config (
          id, weights_json, active_provider_id, active_model, active_dimensions, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          weights_json = excluded.weights_json,
          active_provider_id = excluded.active_provider_id,
          active_model = excluded.active_model,
          active_dimensions = excluded.active_dimensions,
          updated_at = excluded.updated_at`,
      )
      .run(
        JSON.stringify(merged.weights),
        merged.activeProviderId,
        merged.activeModel,
        merged.activeDimensions,
        merged.updatedAt,
      );
    return merged;
  }

  private mapRow(row: EmbeddingRow): EmbeddingVectorRecord {
    let vector: number[] = [];
    try {
      vector = JSON.parse(row.vector_json) as number[];
    } catch {
      vector = [];
    }
    return {
      id: row.id,
      knowledgeItemId: row.knowledge_item_id,
      projectId: row.project_id,
      contentHash: row.content_hash,
      model: row.model,
      providerId: row.provider_id,
      version: row.version,
      dimensions: row.dimensions,
      vector,
      norm: row.norm,
      status: row.status as EmbeddingStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
