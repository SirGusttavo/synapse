import type { Migration } from "./types.js";

/**
 * Migration 019 — Stage 7.3 Real Provider Validation & Model Intelligence History
 *
 * Append-only incremental migration adding:
 * 1. provider_compatibility_matrix — verifiable persisted compatibility matrix across providers & models
 * 2. model_evaluation_history      — reproducible benchmark & validation history per scenario/version
 * 3. model_intelligence_insights   — evidence-backed regression, latency, cost, and stability insights
 *
 * Never stores API keys, secrets, or sensitive user prompts.
 */
export const MIGRATION_019_STAGE73_MODEL_INTELLIGENCE: Migration = {
  version: 19,
  name: "stage73-model-intelligence",
  sql: `
      CREATE TABLE IF NOT EXISTS provider_compatibility_matrix (
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        provider_kind TEXT NOT NULL,
        authentication TEXT NOT NULL,
        generation TEXT NOT NULL,
        streaming TEXT NOT NULL,
        tool_calling TEXT NOT NULL,
        cancellation TEXT NOT NULL,
        context_window_tokens INTEGER,
        context_window_source TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        latency_ms REAL,
        cost_usd REAL,
        cost_status TEXT NOT NULL,
        locality TEXT NOT NULL,
        last_verified_at TEXT NOT NULL,
        evidence TEXT NOT NULL,
        confidence TEXT NOT NULL,
        PRIMARY KEY (provider_id, model_id)
      );

      CREATE INDEX IF NOT EXISTS idx_pcm_provider ON provider_compatibility_matrix (provider_id);
      CREATE INDEX IF NOT EXISTS idx_pcm_verified ON provider_compatibility_matrix (last_verified_at DESC);

      CREATE TABLE IF NOT EXISTS model_evaluation_history (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        model_version TEXT NOT NULL,
        benchmark_version TEXT NOT NULL,
        dataset_version TEXT NOT NULL,
        category TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        evaluation_method TEXT NOT NULL,
        passed INTEGER NOT NULL,
        score REAL NOT NULL,
        latency_ms REAL NOT NULL,
        time_to_first_token_ms REAL,
        tokens_per_second REAL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        estimated_cost_usd REAL,
        actual_cost_usd REAL,
        cost_status TEXT NOT NULL,
        tool_call_expected INTEGER NOT NULL DEFAULT 0,
        tool_call_succeeded INTEGER,
        policy_compliant INTEGER,
        structured_output_valid INTEGER,
        retries INTEGER NOT NULL DEFAULT 0,
        timed_out INTEGER NOT NULL DEFAULT 0,
        confidence TEXT NOT NULL,
        environment TEXT NOT NULL,
        evidence TEXT NOT NULL,
        failure_info TEXT,
        executed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_meh_model_cat
        ON model_evaluation_history (provider_id, model_id, category, benchmark_version, executed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_meh_run
        ON model_evaluation_history (run_id);
      CREATE INDEX IF NOT EXISTS idx_meh_executed
        ON model_evaluation_history (executed_at DESC);

      CREATE TABLE IF NOT EXISTS model_intelligence_insights (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        category TEXT NOT NULL,
        benchmark_version TEXT NOT NULL,
        summary TEXT NOT NULL,
        baseline_value REAL,
        current_value REAL,
        delta_percent REAL,
        sample_size INTEGER NOT NULL,
        confidence TEXT NOT NULL,
        evidence TEXT NOT NULL,
        detected_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mii_model
        ON model_intelligence_insights (provider_id, model_id, detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mii_kind
        ON model_intelligence_insights (kind, detected_at DESC);
    `,
};
