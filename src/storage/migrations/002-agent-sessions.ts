import type { Migration } from "./001-initial.js";

export const MIGRATION_002_AGENT_SESSIONS: Migration = {
  version: 2,
  name: "agent_sessions_steps_and_tool_calls",
  sql: `
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      status TEXT NOT NULL,
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      total_thought_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      iteration_count INTEGER NOT NULL DEFAULT 0,
      tool_call_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated ON agent_sessions (updated_at DESC);

    CREATE TABLE IF NOT EXISTS agent_steps (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      cycle_id INTEGER NOT NULL,
      step_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      estimated_chars INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_steps_seq ON agent_steps (session_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_agent_steps_cycle ON agent_steps (session_id, cycle_id, sequence);

    CREATE TABLE IF NOT EXISTS agent_tool_calls (
      session_id TEXT NOT NULL,
      call_id TEXT NOT NULL,
      task_id TEXT,
      tool_name TEXT NOT NULL,
      api_function_name TEXT NOT NULL,
      sanitized_args_json TEXT NOT NULL,
      status TEXT NOT NULL,
      is_error INTEGER NOT NULL DEFAULT 0,
      sanitized_result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, call_id),
      FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_agent_tool_calls_status ON agent_tool_calls (session_id, status);
  `,
};
