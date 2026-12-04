import type { Migration } from "./types.js";

export const MIGRATION_012_STAGE5_INTELLIGENCE_GOALS: Migration = {
  version: 12,
  name: "012-stage5-intelligence-goals",
  sql: `
    CREATE TABLE IF NOT EXISTS model_routing_rules (
      profile TEXT PRIMARY KEY,
      preferred_provider_id TEXT,
      preferred_model TEXT,
      fallback_provider_ids_json TEXT NOT NULL DEFAULT '[]',
      require_structured_output INTEGER NOT NULL DEFAULT 0,
      require_tool_calling INTEGER NOT NULL DEFAULT 0,
      require_streaming INTEGER NOT NULL DEFAULT 0,
      require_embeddings INTEGER NOT NULL DEFAULT 0,
      min_context_tokens INTEGER,
      max_latency_ms INTEGER,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS model_telemetry (
      id TEXT PRIMARY KEY,
      profile TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      work_id TEXT,
      success INTEGER NOT NULL,
      invalid_output INTEGER NOT NULL DEFAULT 0,
      cancelled INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_model_telemetry_profile ON model_telemetry(profile, recorded_at DESC);
    CREATE INDEX IF NOT EXISTS idx_model_telemetry_provider ON model_telemetry(provider_id, model);
    CREATE INDEX IF NOT EXISTS idx_model_telemetry_work ON model_telemetry(work_id);

    CREATE TABLE IF NOT EXISTS long_term_goals (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL,
      project_ids_json TEXT NOT NULL DEFAULT '[]',
      learning_goal_ids_json TEXT NOT NULL DEFAULT '[]',
      work_ids_json TEXT NOT NULL DEFAULT '[]',
      target_date TEXT,
      progress_percent INTEGER NOT NULL DEFAULT 0,
      milestones_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_long_term_goals_status ON long_term_goals(status, updated_at DESC);
  `,
};
