import type { Migration } from "./types.js";

export const MIGRATION_018_STAGE7_AI_ORCHESTRATION: Migration = {
  version: 18,
  name: "stage7-ai-orchestration",
  sql: `
    CREATE TABLE IF NOT EXISTS model_catalog (
      id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      provider_kind TEXT NOT NULL,
      display_name TEXT NOT NULL,
      family TEXT NOT NULL,
      quality_tier TEXT NOT NULL CHECK (quality_tier IN ('BASIC', 'STANDARD', 'HIGH', 'FRONTIER')),
      speed_tier TEXT NOT NULL CHECK (speed_tier IN ('FAST', 'BALANCED', 'THOROUGH')),
      privacy_class TEXT NOT NULL CHECK (privacy_class IN ('LOCAL_PRIVATE', 'CLOUD_STANDARD')),
      is_paid INTEGER NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL,
      pricing_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      deprecated INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL CHECK (source IN ('CATALOG_DEFAULT', 'LIVE_DISCOVERY', 'USER_OVERRIDE')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider_id, id)
    );

    CREATE INDEX IF NOT EXISTS idx_model_catalog_provider
      ON model_catalog(provider_id, enabled);

    CREATE TABLE IF NOT EXISTS ai_execution_accounting (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      correlation_id TEXT,
      project_id TEXT,
      work_order_id TEXT,
      work_id TEXT,
      task_id TEXT,
      agent_id TEXT,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      routing_mode TEXT NOT NULL,
      profile TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('COMPLETED', 'FAILED', 'CANCELLED', 'FALLBACK_SUCCEEDED')),
      estimated_input_tokens INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER,
      output_tokens INTEGER,
      thought_tokens INTEGER,
      total_tokens INTEGER,
      estimated_cost_usd REAL,
      actual_cost_usd REAL,
      cost_status TEXT NOT NULL CHECK (cost_status IN ('FREE_LOCAL', 'KNOWN', 'UNKNOWN')),
      duration_ms INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0,
      fallback_used INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_accounting_project
      ON ai_execution_accounting(project_id, recorded_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ai_accounting_workorder
      ON ai_execution_accounting(work_order_id, recorded_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ai_accounting_provider
      ON ai_execution_accounting(provider_id, recorded_at DESC);

    CREATE TABLE IF NOT EXISTS agent_profiles (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('ARCHITECT', 'DEVELOPER', 'RESEARCHER', 'ANALYST', 'REVIEWER', 'COORDINATOR')),
      instructions TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      restrictions_json TEXT NOT NULL,
      model_preferences_json TEXT NOT NULL,
      allowed_scopes_json TEXT NOT NULL,
      execution_limits_json TEXT NOT NULL,
      context_requirements_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PAUSED', 'DISABLED')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_profiles_role
      ON agent_profiles(role, status);

    CREATE TABLE IF NOT EXISTS orchestration_runs (
      id TEXT PRIMARY KEY,
      correlation_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      work_order_id TEXT NOT NULL,
      root_work_id TEXT,
      objective TEXT NOT NULL,
      complexity TEXT NOT NULL CHECK (complexity IN ('LOW', 'MEDIUM', 'HIGH')),
      strategy TEXT NOT NULL CHECK (strategy IN ('SEQUENTIAL', 'PARALLEL', 'HIERARCHICAL', 'REVIEW_BASED', 'CONSENSUS')),
      autonomy_level TEXT NOT NULL CHECK (autonomy_level IN ('OBSERVE', 'ASSIST', 'SUPERVISED', 'AUTONOMOUS')),
      routing_mode TEXT NOT NULL,
      coordinator_agent_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PLANNING', 'RUNNING', 'WAITING_APPROVAL', 'IN_REVIEW', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED')),
      max_agents INTEGER NOT NULL,
      max_handoff_depth INTEGER NOT NULL,
      current_handoff_depth INTEGER NOT NULL DEFAULT 0,
      nodes_json TEXT NOT NULL,
      review_verdict_id TEXT,
      review_approved INTEGER NOT NULL DEFAULT 0,
      final_summary TEXT,
      total_tokens INTEGER,
      known_cost_usd REAL NOT NULL DEFAULT 0,
      unknown_cost_calls INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_project
      ON orchestration_runs(project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_orchestration_runs_workorder
      ON orchestration_runs(work_order_id);

    CREATE TABLE IF NOT EXISTS orchestration_checkpoints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
      task_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('STARTED', 'COMPLETED', 'FAILED', 'WAITING_APPROVAL', 'CANCELLED')),
      idempotency_key TEXT NOT NULL,
      output_digest TEXT,
      output_summary TEXT,
      attempt_number INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      UNIQUE (run_id, task_key, idempotency_key)
    );

    CREATE INDEX IF NOT EXISTS idx_orchestration_checkpoints_run
      ON orchestration_checkpoints(run_id, task_key, created_at DESC);

    CREATE TABLE IF NOT EXISTS orchestration_handoffs (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
      from_agent_id TEXT NOT NULL,
      to_agent_id TEXT NOT NULL,
      from_task_key TEXT NOT NULL,
      to_task_key TEXT NOT NULL,
      depth INTEGER NOT NULL,
      payload_summary TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      redacted INTEGER NOT NULL DEFAULT 1,
      untrusted_source INTEGER NOT NULL DEFAULT 1,
      injection_checked INTEGER NOT NULL DEFAULT 1,
      injection_blocked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orchestration_handoffs_run
      ON orchestration_handoffs(run_id, created_at ASC);
  `,
};
