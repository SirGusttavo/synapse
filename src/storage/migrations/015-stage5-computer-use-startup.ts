import type { Migration } from "./types.js";

export const MIGRATION_015_STAGE5_COMPUTER_USE_STARTUP: Migration = {
  version: 15,
  name: "015-stage5-computer-use-startup",
  sql: `
    CREATE TABLE IF NOT EXISTS computer_use_policies (
      id TEXT PRIMARY KEY,
      allowed_domains_json TEXT NOT NULL DEFAULT '[]',
      blocked_domains_json TEXT NOT NULL DEFAULT '[]',
      allow_downloads INTEGER NOT NULL DEFAULT 0,
      max_redirects INTEGER NOT NULL DEFAULT 5,
      max_session_minutes INTEGER NOT NULL DEFAULT 15,
      max_steps_per_session INTEGER NOT NULL DEFAULT 40,
      require_approval_unknown_domains INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS browser_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      work_id TEXT,
      status TEXT NOT NULL,
      current_url TEXT,
      title TEXT,
      allowed_domains_json TEXT NOT NULL DEFAULT '[]',
      steps_executed INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      stopped_at TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_browser_sessions_status ON browser_sessions(status, started_at DESC);

    CREATE TABLE IF NOT EXISTS computer_use_actions (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      project_id TEXT,
      work_id TEXT,
      action_type TEXT NOT NULL,
      target TEXT NOT NULL,
      risk_level TEXT NOT NULL,
      approval_id TEXT,
      approval_status TEXT NOT NULL,
      status TEXT NOT NULL,
      verification_json TEXT,
      injection_json TEXT NOT NULL DEFAULT '{"detected":false,"severity":"NONE","patterns":[],"excerpt":null}',
      screenshot_path TEXT,
      result_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cu_actions_session ON computer_use_actions(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cu_actions_status ON computer_use_actions(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS windows_startup_config (
      id TEXT PRIMARY KEY,
      task_name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'DAEMON_ONLY',
      node_path TEXT NOT NULL,
      cli_path TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      last_boot_at TEXT,
      last_error TEXT,
      installed_at TEXT,
      updated_at TEXT NOT NULL
    );
  `,
};
