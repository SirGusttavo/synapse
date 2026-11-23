import type { Migration } from "./types.js";

export const MIGRATION_005_WORK_MANAGEMENT: Migration = {
  version: 5,
  name: "work_items_tasks_attempts_and_events",
  sql: `
    CREATE TABLE IF NOT EXISTS work_items (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'MEDIUM',
      version INTEGER NOT NULL DEFAULT 1,
      plan_json TEXT,
      report_json TEXT,
      linked_session_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      last_activity_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_work_items_project_status ON work_items (project_id, status);
    CREATE INDEX IF NOT EXISTS idx_work_items_status ON work_items (status);
    CREATE INDEX IF NOT EXISTS idx_work_items_last_activity ON work_items (last_activity_at DESC);

    CREATE TABLE IF NOT EXISTS work_tasks (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      plan_task_key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'MEDIUM',
      sequence INTEGER NOT NULL,
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      requires_approval INTEGER NOT NULL DEFAULT 0,
      has_side_effects INTEGER NOT NULL DEFAULT 0,
      assigned_provider TEXT,
      execution_attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_id TEXT,
      result_json TEXT,
      error_json TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (work_id, plan_task_key),
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE CASCADE
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_work_tasks_work_seq ON work_tasks (work_id, sequence ASC);
    CREATE INDEX IF NOT EXISTS idx_work_tasks_work_status ON work_tasks (work_id, status);

    CREATE TABLE IF NOT EXISTS work_task_attempts (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      work_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL,
      provider_id TEXT,
      session_id TEXT,
      status TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      result_json TEXT,
      error_json TEXT,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE (task_id, attempt_number),
      FOREIGN KEY (task_id) REFERENCES work_tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE CASCADE
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_work_attempts_task ON work_task_attempts (task_id, attempt_number DESC);
    CREATE INDEX IF NOT EXISTS idx_work_attempts_work_status ON work_task_attempts (work_id, status);

    CREATE TABLE IF NOT EXISTS work_events (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      task_id TEXT,
      project_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (work_id) REFERENCES work_items(id) ON DELETE CASCADE,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_work_events_work_created ON work_events (work_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_work_events_project ON work_events (project_id, created_at DESC);
  `,
};
