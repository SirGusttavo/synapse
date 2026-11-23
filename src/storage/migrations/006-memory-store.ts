import type { Migration } from "./types.js";

export const MIGRATION_006_MEMORY_STORE: Migration = {
  version: 6,
  name: "project_scoped_memory_entries",
  sql: `
    CREATE TABLE IF NOT EXISTS memory_entries (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      work_id TEXT,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      origin TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      invalidated_reason TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      invalidated_at TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE SET NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_memory_project_status_cat
      ON memory_entries (project_id, status, category, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_work_id
      ON memory_entries (work_id);
  `,
};
