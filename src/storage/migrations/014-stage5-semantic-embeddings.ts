import type { Migration } from "./types.js";

export const MIGRATION_014_STAGE5_SEMANTIC_EMBEDDINGS: Migration = {
  version: 14,
  name: "014-stage5-semantic-embeddings",
  sql: `
    CREATE TABLE IF NOT EXISTS knowledge_embeddings (
      id TEXT PRIMARY KEY,
      knowledge_item_id TEXT NOT NULL UNIQUE,
      project_id TEXT,
      content_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '1',
      dimensions INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      norm REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'INDEXED',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (knowledge_item_id) REFERENCES knowledge_items(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_embeddings_project ON knowledge_embeddings(project_id);
    CREATE INDEX IF NOT EXISTS idx_knowledge_embeddings_status ON knowledge_embeddings(status);
    CREATE INDEX IF NOT EXISTS idx_knowledge_embeddings_model ON knowledge_embeddings(model, dimensions);

    CREATE TABLE IF NOT EXISTS semantic_search_config (
      id TEXT PRIMARY KEY,
      weights_json TEXT NOT NULL,
      active_provider_id TEXT,
      active_model TEXT,
      active_dimensions INTEGER,
      updated_at TEXT NOT NULL
    );
  `,
};
