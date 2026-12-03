import type { Migration } from "./types.js";

export const MIGRATION_008_AUTONOMY_SCHEDULER: Migration = {
  version: 8,
  name: "autonomy_scheduler_leases_resources",
  sql: `
    CREATE TABLE IF NOT EXISTS process_leases (
      lease_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      hostname TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_process_leases_expires
      ON process_leases (expires_at);

    CREATE TABLE IF NOT EXISTS daemon_state (
      id TEXT PRIMARY KEY,
      pid INTEGER,
      state TEXT NOT NULL,
      started_at TEXT,
      last_heartbeat_at TEXT,
      stopped_at TEXT,
      autonomy_mode TEXT NOT NULL DEFAULT 'OBSERVE',
      active_runs INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      objective TEXT NOT NULL,
      job_kind TEXT NOT NULL,
      schedule_kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      project_id TEXT,
      autonomy_mode TEXT NOT NULL DEFAULT 'OBSERVE',
      allowed_provider_id TEXT,
      approval_policy TEXT NOT NULL DEFAULT 'APPROVE_ON_MUTATION',
      missed_run_policy TEXT NOT NULL DEFAULT 'RUN_ONCE',
      timezone TEXT NOT NULL DEFAULT 'local',
      interval_minutes INTEGER,
      time_of_day TEXT,
      day_of_week INTEGER,
      run_at TEXT,
      event_trigger TEXT,
      max_duration_ms INTEGER NOT NULL DEFAULT 120000,
      max_retries INTEGER NOT NULL DEFAULT 2,
      payload_json TEXT NOT NULL DEFAULT '{}',
      next_run_at TEXT,
      last_run_at TEXT,
      last_run_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_schedules_status_next
      ON schedules (status, next_run_at);

    CREATE TABLE IF NOT EXISTS schedule_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      scheduled_for TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      work_id TEXT,
      lease_owner TEXT,
      summary TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_started
      ON schedule_runs (schedule_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS resource_limits (
      id TEXT PRIMARY KEY,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS resource_usage_log (
      id TEXT PRIMARY KEY,
      job_id TEXT,
      work_id TEXT,
      provider_id TEXT,
      category TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      download_bytes INTEGER NOT NULL DEFAULT 0,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      cpu_percent REAL,
      memory_rss_mb REAL NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_resource_usage_recorded
      ON resource_usage_log (recorded_at DESC);
  `,
};
