import type { Migration } from "./types.js";

export const MIGRATION_016_STAGE6_HANDOFF_LEDGER: Migration = {
  version: 16,
  name: "stage6-handoff-ledger",
  sql: `
    CREATE TABLE IF NOT EXISTS agent_principals (
      actor_id TEXT PRIMARY KEY,
      actor_kind TEXT NOT NULL CHECK (
        actor_kind IN ('HUMAN', 'IMPLEMENTER_AGENT', 'REVIEWER_AGENT', 'SYSTEM_DAEMON', 'EXTERNAL_SERVICE')
      ),
      display_name TEXT NOT NULL,
      scopes_json TEXT NOT NULL DEFAULT '[]',
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      session_id TEXT,
      issued_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_agent_principals_kind ON agent_principals(actor_kind);

    CREATE TABLE IF NOT EXISTS approval_governance (
      approval_id TEXT PRIMARY KEY REFERENCES work_approvals(id) ON DELETE CASCADE,
      risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
      requires_human_only INTEGER NOT NULL DEFAULT 0,
      requester_actor_id TEXT NOT NULL,
      requester_actor_kind TEXT,
      decider_actor_kind TEXT,
      content_digest TEXT NOT NULL,
      nonce TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      consumed_by TEXT,
      revalidated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_approval_governance_expires ON approval_governance(expires_at);

    CREATE TABLE IF NOT EXISTS agent_work_orders (
      order_id TEXT PRIMARY KEY,
      project_id TEXT,
      correlation_id TEXT NOT NULL,
      parent_order_id TEXT REFERENCES agent_work_orders(order_id) ON DELETE SET NULL,
      idempotency_key TEXT UNIQUE,
      created_by TEXT NOT NULL,
      assigned_to TEXT,
      objective TEXT NOT NULL,
      scope_json TEXT NOT NULL DEFAULT '[]',
      constraints_json TEXT NOT NULL DEFAULT '[]',
      acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
      context_summary TEXT NOT NULL DEFAULT '',
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
      requested_capabilities_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (
        status IN (
          'OPEN', 'ASSIGNED', 'IN_PROGRESS', 'IN_REVIEW', 'CHANGES_REQUESTED',
          'APPROVED', 'CLOSED', 'ESCALATED_TO_HUMAN', 'CANCELLED'
        )
      ),
      review_cycle_count INTEGER NOT NULL DEFAULT 0,
      max_review_cycles INTEGER NOT NULL DEFAULT 3,
      closure_summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_work_orders_status ON agent_work_orders(status);
    CREATE INDEX IF NOT EXISTS idx_work_orders_project ON agent_work_orders(project_id);
    CREATE INDEX IF NOT EXISTS idx_work_orders_correlation ON agent_work_orders(correlation_id);
    CREATE INDEX IF NOT EXISTS idx_work_orders_parent ON agent_work_orders(parent_order_id);

    CREATE TABLE IF NOT EXISTS agent_run_receipts (
      receipt_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES agent_work_orders(order_id) ON DELETE CASCADE,
      correlation_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      branch TEXT,
      start_commit TEXT,
      end_commit TEXT,
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      commands_executed_json TEXT NOT NULL DEFAULT '[]',
      tests_executed_json TEXT NOT NULL DEFAULT '[]',
      results_summary TEXT NOT NULL,
      errors_json TEXT NOT NULL DEFAULT '[]',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      log_refs_json TEXT NOT NULL DEFAULT '[]',
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      checks_passed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_run_receipts_order ON agent_run_receipts(order_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS agent_review_verdicts (
      verdict_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES agent_work_orders(order_id) ON DELETE CASCADE,
      receipt_id TEXT REFERENCES agent_run_receipts(receipt_id) ON DELETE SET NULL,
      correlation_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      reviewer_kind TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('APPROVED', 'CHANGES_REQUESTED', 'REJECTED')),
      evaluated_criteria_json TEXT NOT NULL DEFAULT '[]',
      findings_json TEXT NOT NULL DEFAULT '[]',
      risks_json TEXT NOT NULL DEFAULT '[]',
      justification TEXT NOT NULL,
      requires_reexecution INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_review_verdicts_order ON agent_review_verdicts(order_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS agent_handoff_transitions (
      transition_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES agent_work_orders(order_id) ON DELETE CASCADE,
      correlation_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_kind TEXT,
      reason TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_handoff_transitions_order ON agent_handoff_transitions(order_id, created_at ASC);
  `,
};
