import type { Migration } from "./types.js";

export const MIGRATION_003_SESSION_INDEXES: Migration = {
  version: 3,
  name: "session_lookup_indexes",
  sql: `
    CREATE INDEX IF NOT EXISTS idx_tasks_session_id ON tasks (session_id);
    CREATE INDEX IF NOT EXISTS idx_audit_session_id ON audit_events (session_id);
  `,
};
