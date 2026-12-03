import type { Migration } from "./types.js";

export const MIGRATION_009_RESEARCH_KNOWLEDGE: Migration = {
  version: 9,
  name: "research_engine_and_knowledge_store_fts5",
  sql: `
    CREATE TABLE IF NOT EXISTS research_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      type TEXT NOT NULL,
      poll_interval_minutes INTEGER NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      last_checked_at TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      error_history_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_research_sources_status
      ON research_sources (status, type);

    CREATE TABLE IF NOT EXISTS research_topics (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      keywords_json TEXT NOT NULL DEFAULT '[]',
      knowledge_level TEXT NOT NULL DEFAULT 'INTERMEDIATE',
      objectives_json TEXT NOT NULL DEFAULT '[]',
      source_ids_json TEXT NOT NULL DEFAULT '[]',
      priority TEXT NOT NULL DEFAULT 'MEDIUM',
      poll_interval_minutes INTEGER NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS discovered_items (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      topic_ids_json TEXT NOT NULL DEFAULT '[]',
      external_id TEXT NOT NULL,
      canonical_url TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT,
      published_at TEXT,
      content_access_mode TEXT NOT NULL,
      raw_excerpt TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL,
      relevance_score INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'DISCOVERED',
      knowledge_item_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      discovered_at TEXT NOT NULL,
      UNIQUE (source_id, canonical_url),
      FOREIGN KEY (source_id) REFERENCES research_sources(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_discovered_items_url_hash
      ON discovered_items (canonical_url, content_hash);

    CREATE TABLE IF NOT EXISTS knowledge_items (
      id TEXT PRIMARY KEY,
      source_id TEXT,
      discovered_item_id TEXT,
      canonical_url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      author TEXT,
      source_type TEXT NOT NULL,
      content_access_mode TEXT NOT NULL,
      published_at TEXT,
      analyzed_at TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      raw_text_excerpt TEXT NOT NULL DEFAULT '',
      extraction_json TEXT NOT NULL,
      topic_ids_json TEXT NOT NULL DEFAULT '[]',
      relevance_score INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_items_updated
      ON knowledge_items (updated_at DESC);

    CREATE TABLE IF NOT EXISTS knowledge_versions (
      id TEXT PRIMARY KEY,
      knowledge_item_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      summary TEXT NOT NULL,
      analyzed_at TEXT NOT NULL,
      FOREIGN KEY (knowledge_item_id) REFERENCES knowledge_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_versions_item
      ON knowledge_versions (knowledge_item_id, version DESC);

    CREATE TABLE IF NOT EXISTS knowledge_relations (
      id TEXT PRIMARY KEY,
      from_item_id TEXT NOT NULL,
      to_item_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      shared_terms_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      UNIQUE (from_item_id, to_item_id, relation_type),
      FOREIGN KEY (from_item_id) REFERENCES knowledge_items(id) ON DELETE CASCADE,
      FOREIGN KEY (to_item_id) REFERENCES knowledge_items(id) ON DELETE CASCADE
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      item_id UNINDEXED,
      title,
      main_subject,
      summary,
      concepts,
      technologies,
      raw_excerpt
    );
  `,
};
