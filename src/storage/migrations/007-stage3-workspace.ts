import type { Migration } from "./types.js";

export const MIGRATION_007_STAGE3_WORKSPACE: Migration = {
  version: 7,
  name: "provider_configs_credential_registry_and_work_approvals",
  sql: `
    CREATE TABLE IF NOT EXISTS provider_configs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      display_name TEXT NOT NULL,
      base_url TEXT,
      default_model TEXT,
      timeout_ms INTEGER NOT NULL DEFAULT 30000,
      enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      credential_ref TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      last_health_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_provider_configs_enabled ON provider_configs (enabled, is_default DESC);

    -- Metadata index only: secret values are NEVER stored in SQLite (OS Credential Vault exclusively)
    CREATE TABLE IF NOT EXISTS credential_registry (
      cred_key TEXT PRIMARY KEY,
      provider_id TEXT,
      label TEXT NOT NULL,
      backend TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS work_approvals (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      task_id TEXT,
      project_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      affected_resources_json TEXT NOT NULL DEFAULT '[]',
      expected_impact TEXT NOT NULL,
      reason TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      decided_by TEXT,
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_work_approvals_status ON work_approvals (status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_work_approvals_work ON work_approvals (work_id, status);
    CREATE INDEX IF NOT EXISTS idx_work_approvals_project ON work_approvals (project_id, status);
  `,
};
