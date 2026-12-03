import type { DatabaseSync } from "node:sqlite";
import { StorageError, WorkError } from "../../kernel/errors.js";
import type { WorkApprovalRecord, WorkApprovalStatus } from "../../kernel/stage3-types.js";
import { isSqliteBusyError } from "../database.js";

export interface ApprovalQueryFilter {
  projectId?: string;
  workId?: string;
  status?: WorkApprovalStatus;
  limit?: number;
}

export interface IApprovalRepository {
  create(record: WorkApprovalRecord): WorkApprovalRecord;
  findById(id: string): WorkApprovalRecord | null;
  findPendingByTask(workId: string, taskId: string): WorkApprovalRecord | null;
  list(filter?: ApprovalQueryFilter): WorkApprovalRecord[];
  decide(params: {
    id: string;
    status: Exclude<WorkApprovalStatus, "PENDING">;
    decidedBy: string;
    decisionNote: string | null;
    decidedAt?: string;
  }): WorkApprovalRecord;
}

interface ApprovalRow {
  id: string;
  work_id: string;
  task_id: string | null;
  project_id: string;
  operation: string;
  affected_resources_json: string;
  expected_impact: string;
  reason: string;
  requested_by: string;
  status: string;
  decided_by: string | null;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

function parseResources(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapRow(row: ApprovalRow): WorkApprovalRecord {
  return {
    id: row.id,
    workId: row.work_id,
    taskId: row.task_id,
    projectId: row.project_id,
    operation: row.operation,
    affectedResources: parseResources(row.affected_resources_json),
    expectedImpact: row.expected_impact,
    reason: row.reason,
    requestedBy: row.requested_by,
    status: row.status as WorkApprovalStatus,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export class SqliteApprovalRepository implements IApprovalRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public create(record: WorkApprovalRecord): WorkApprovalRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO work_approvals (
            id, work_id, task_id, project_id, operation, affected_resources_json,
            expected_impact, reason, requested_by, status, decided_by, decision_note,
            created_at, decided_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.workId,
          record.taskId,
          record.projectId,
          record.operation,
          JSON.stringify(record.affectedResources),
          record.expectedImpact,
          record.reason,
          record.requestedBy,
          record.status,
          record.decidedBy,
          record.decisionNote,
          record.createdAt,
          record.decidedAt,
        );
      return record;
    } catch (error) {
      throw new StorageError(`Failed to create work approval '${record.id}'`, {
        details: { approvalId: record.id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findById(id: string): WorkApprovalRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM work_approvals WHERE id = ?").get(id) as
        | ApprovalRow
        | undefined;
      return row ? mapRow(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find work approval '${id}'`, {
        details: { approvalId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findPendingByTask(workId: string, taskId: string): WorkApprovalRecord | null {
    try {
      const row = this.db
        .prepare(
          "SELECT * FROM work_approvals WHERE work_id = ? AND task_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1",
        )
        .get(workId, taskId) as ApprovalRow | undefined;
      return row ? mapRow(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find pending approval for task '${taskId}'`, {
        details: { workId, taskId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public list(filter: ApprovalQueryFilter = {}): WorkApprovalRecord[] {
    try {
      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (filter.projectId) {
        clauses.push("project_id = ?");
        params.push(filter.projectId);
      }
      if (filter.workId) {
        clauses.push("work_id = ?");
        params.push(filter.workId);
      }
      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = filter.limit ?? 100;
      params.push(limit);

      const rows = this.db
        .prepare(`SELECT * FROM work_approvals ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as unknown as ApprovalRow[];
      return rows.map(mapRow);
    } catch (error) {
      throw new StorageError("Failed to list work approvals", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public decide(params: {
    id: string;
    status: Exclude<WorkApprovalStatus, "PENDING">;
    decidedBy: string;
    decisionNote: string | null;
    decidedAt?: string;
  }): WorkApprovalRecord {
    const decidedAt = params.decidedAt ?? new Date().toISOString();
    try {
      const existing = this.findById(params.id);
      if (!existing) {
        throw new WorkError(`Approval request '${params.id}' not found`, {
          details: { approvalId: params.id },
        });
      }
      if (existing.status !== "PENDING") {
        throw new WorkError(
          `Approval request '${params.id}' already resolved with status ${existing.status}`,
          { details: { approvalId: params.id, status: existing.status } },
        );
      }
      // Security invariant: an action/actor cannot approve its own approval request
      if (existing.requestedBy.trim().toLowerCase() === params.decidedBy.trim().toLowerCase()) {
        throw new WorkError(
          `Self-approval denied: actor '${params.decidedBy}' cannot approve its own request`,
          { details: { approvalId: params.id, actor: params.decidedBy } },
        );
      }

      const res = this.db
        .prepare(
          `UPDATE work_approvals
           SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
           WHERE id = ? AND status = 'PENDING'`,
        )
        .run(params.status, params.decidedBy, params.decisionNote, decidedAt, params.id);

      if (Number(res.changes) === 0) {
        throw new WorkError(`Concurrent decision conflict for approval '${params.id}'`, {
          details: { approvalId: params.id, conflict: true },
        });
      }

      const updated = this.findById(params.id);
      if (!updated) {
        throw new StorageError(`Approval '${params.id}' disappeared after update`);
      }
      return updated;
    } catch (error) {
      if (error instanceof WorkError || error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to decide approval '${params.id}'`, {
        details: { approvalId: params.id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
