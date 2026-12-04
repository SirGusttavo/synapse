import type { Migration } from "./types.js";

export const MIGRATION_013_STAGE5_AUDIOVISUAL: Migration = {
  version: 13,
  name: "013-stage5-audiovisual",
  sql: `
    CREATE TABLE IF NOT EXISTS media_assets (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT NOT NULL,
      source_url TEXT,
      file_path TEXT,
      format TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      duration_seconds REAL,
      language TEXT,
      engine TEXT,
      model TEXT,
      access_mode TEXT NOT NULL,
      status TEXT NOT NULL,
      segments_json TEXT NOT NULL DEFAULT '[]',
      transcript_text TEXT NOT NULL DEFAULT '',
      analysis_json TEXT,
      knowledge_item_id TEXT,
      provenance_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_assets_sha256 ON media_assets(sha256);
    CREATE INDEX IF NOT EXISTS idx_media_assets_status ON media_assets(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_media_assets_project ON media_assets(project_id);
  `,
};
