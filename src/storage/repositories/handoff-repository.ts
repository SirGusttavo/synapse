import type { DatabaseSync } from "node:sqlite";
import { HandoffError, StorageError } from "../../kernel/errors.js";
import type {
  ActorCapability,
  ActorKind,
  ActorPrincipal,
  ActorScope,
  ApprovalGovernanceRecord,
  GovernanceRiskLevel,
  HandoffTransitionRecord,
  ReviewVerdictOutcome,
  ReviewVerdictRecord,
  RunReceiptRecord,
  WorkOrderRecord,
  WorkOrderStatus,
  WorkOrderWorkItemLink,
  WorkOrderWorkItemLinkRole,
} from "../../kernel/stage6-types.js";
import { isSqliteBusyError } from "../database.js";

export interface WorkOrderQueryFilter {
  projectId?: string;
  status?: WorkOrderStatus;
  assignedTo?: string;
  correlationId?: string;
  parentOrderId?: string;
  limit?: number;
}

export interface IHandoffRepository {
  upsertPrincipal(principal: ActorPrincipal): ActorPrincipal;
  findPrincipal(actorId: string): ActorPrincipal | null;
  listPrincipals(kind?: ActorKind): ActorPrincipal[];
  revokePrincipal(actorId: string, revokedAt?: string): ActorPrincipal | null;

  createApprovalGovernance(record: ApprovalGovernanceRecord): ApprovalGovernanceRecord;
  findApprovalGovernance(approvalId: string): ApprovalGovernanceRecord | null;
  recordApprovalDeciderKind(approvalId: string, deciderKind: ActorKind | null): void;
  consumeApprovalGovernance(params: {
    approvalId: string;
    consumedBy: string;
    consumedAt: string;
  }): boolean;

  createWorkOrder(
    order: WorkOrderRecord,
    initialTransition: HandoffTransitionRecord,
  ): WorkOrderRecord;
  findWorkOrderById(orderId: string): WorkOrderRecord | null;
  findWorkOrderByIdempotencyKey(idempotencyKey: string): WorkOrderRecord | null;
  listWorkOrders(filter?: WorkOrderQueryFilter): WorkOrderRecord[];
  listChildOrders(parentOrderId: string): WorkOrderRecord[];
  updateWorkOrderWithTransition(
    order: WorkOrderRecord,
    transition: HandoffTransitionRecord,
    expectedFromStatus?: WorkOrderStatus,
  ): WorkOrderRecord;

  createRunReceipt(receipt: RunReceiptRecord): RunReceiptRecord;
  listRunReceipts(orderId: string): RunReceiptRecord[];

  createReviewVerdictWithOrderUpdate(params: {
    verdict: ReviewVerdictRecord;
    updatedOrder: WorkOrderRecord;
    transition: HandoffTransitionRecord;
    expectedFromStatus?: WorkOrderStatus;
    expectedReviewCycleCount?: number;
  }): ReviewVerdictRecord;
  listReviewVerdicts(orderId: string): ReviewVerdictRecord[];

  listTransitions(orderId: string): HandoffTransitionRecord[];

  linkWorkItem(link: WorkOrderWorkItemLink): WorkOrderWorkItemLink;
  unlinkWorkItem(orderId: string, workId: string): boolean;
  listWorkItemLinks(orderId: string): WorkOrderWorkItemLink[];
  findOrderIdByWorkId(workId: string): string | null;
}

interface PrincipalRow {
  actor_id: string;
  actor_kind: string;
  display_name: string;
  scopes_json: string;
  capabilities_json: string;
  session_id: string | null;
  issued_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  metadata_json: string;
}

interface GovernanceRow {
  approval_id: string;
  risk_level: string;
  requires_human_only: number;
  requester_actor_id: string;
  requester_actor_kind: string | null;
  decider_actor_kind: string | null;
  content_digest: string;
  nonce: string;
  expires_at: string;
  consumed_at: string | null;
  consumed_by: string | null;
  revalidated_at: string | null;
}

interface WorkOrderRow {
  order_id: string;
  project_id: string | null;
  correlation_id: string;
  parent_order_id: string | null;
  idempotency_key: string | null;
  created_by: string;
  assigned_to: string | null;
  objective: string;
  scope_json: string;
  constraints_json: string;
  acceptance_criteria_json: string;
  context_summary: string;
  dependencies_json: string;
  risk_level: string;
  requested_capabilities_json: string;
  status: string;
  review_cycle_count: number;
  max_review_cycles: number;
  closure_summary: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

interface RunReceiptRow {
  receipt_id: string;
  order_id: string;
  correlation_id: string;
  actor_id: string;
  branch: string | null;
  start_commit: string | null;
  end_commit: string | null;
  changed_files_json: string;
  commands_executed_json: string;
  tests_executed_json: string;
  results_summary: string;
  errors_json: string;
  duration_ms: number;
  log_refs_json: string;
  evidence_refs_json: string;
  checks_passed: number;
  created_at: string;
}

interface ReviewVerdictRow {
  verdict_id: string;
  order_id: string;
  receipt_id: string | null;
  correlation_id: string;
  reviewer_id: string;
  reviewer_kind: string;
  outcome: string;
  evaluated_criteria_json: string;
  findings_json: string;
  risks_json: string;
  justification: string;
  requires_reexecution: number;
  created_at: string;
}

interface TransitionRow {
  transition_id: string;
  order_id: string;
  correlation_id: string;
  from_status: string | null;
  to_status: string;
  actor_id: string;
  actor_kind: string | null;
  reason: string;
  metadata_json: string;
  created_at: string;
}

function parseStringArray<T extends string = string>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is T => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapPrincipal(row: PrincipalRow): ActorPrincipal {
  return {
    actorId: row.actor_id,
    actorKind: row.actor_kind as ActorKind,
    displayName: row.display_name,
    scopes: parseStringArray<ActorScope>(row.scopes_json),
    capabilities: parseStringArray<ActorCapability>(row.capabilities_json),
    sessionId: row.session_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    metadata: parseJsonObject(row.metadata_json),
  };
}

function mapGovernance(row: GovernanceRow): ApprovalGovernanceRecord {
  return {
    approvalId: row.approval_id,
    riskLevel: row.risk_level as GovernanceRiskLevel,
    requiresHumanOnly: row.requires_human_only === 1,
    requesterActorId: row.requester_actor_id,
    requesterActorKind: (row.requester_actor_kind as ActorKind | null) ?? null,
    deciderActorKind: (row.decider_actor_kind as ActorKind | null) ?? null,
    contentDigest: row.content_digest,
    nonce: row.nonce,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    consumedBy: row.consumed_by,
    revalidatedAt: row.revalidated_at,
  };
}

function mapWorkOrder(row: WorkOrderRow): WorkOrderRecord {
  return {
    orderId: row.order_id,
    projectId: row.project_id,
    correlationId: row.correlation_id,
    parentOrderId: row.parent_order_id,
    idempotencyKey: row.idempotency_key,
    createdBy: row.created_by,
    assignedTo: row.assigned_to,
    objective: row.objective,
    scope: parseStringArray(row.scope_json),
    constraints: parseStringArray(row.constraints_json),
    acceptanceCriteria: parseStringArray(row.acceptance_criteria_json),
    contextSummary: row.context_summary,
    dependencies: parseStringArray(row.dependencies_json),
    riskLevel: row.risk_level as GovernanceRiskLevel,
    requestedCapabilities: parseStringArray<ActorCapability>(row.requested_capabilities_json),
    status: row.status as WorkOrderStatus,
    reviewCycleCount: row.review_cycle_count,
    maxReviewCycles: row.max_review_cycles,
    closureSummary: row.closure_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

function mapReceipt(row: RunReceiptRow): RunReceiptRecord {
  return {
    receiptId: row.receipt_id,
    orderId: row.order_id,
    correlationId: row.correlation_id,
    actorId: row.actor_id,
    branch: row.branch,
    startCommit: row.start_commit,
    endCommit: row.end_commit,
    changedFiles: parseStringArray(row.changed_files_json),
    commandsExecuted: parseStringArray(row.commands_executed_json),
    testsExecuted: parseStringArray(row.tests_executed_json),
    resultsSummary: row.results_summary,
    errors: parseStringArray(row.errors_json),
    durationMs: row.duration_ms,
    logRefs: parseStringArray(row.log_refs_json),
    evidenceRefs: parseStringArray(row.evidence_refs_json),
    checksPassed: row.checks_passed === 1,
    createdAt: row.created_at,
  };
}

function mapVerdict(row: ReviewVerdictRow): ReviewVerdictRecord {
  return {
    verdictId: row.verdict_id,
    orderId: row.order_id,
    receiptId: row.receipt_id,
    correlationId: row.correlation_id,
    reviewerId: row.reviewer_id,
    reviewerKind: row.reviewer_kind as ActorKind,
    outcome: row.outcome as ReviewVerdictOutcome,
    evaluatedCriteria: parseStringArray(row.evaluated_criteria_json),
    findings: parseStringArray(row.findings_json),
    risks: parseStringArray(row.risks_json),
    justification: row.justification,
    requiresReexecution: row.requires_reexecution === 1,
    createdAt: row.created_at,
  };
}

function mapTransition(row: TransitionRow): HandoffTransitionRecord {
  return {
    transitionId: row.transition_id,
    orderId: row.order_id,
    correlationId: row.correlation_id,
    fromStatus: (row.from_status as WorkOrderStatus | null) ?? null,
    toStatus: row.to_status as WorkOrderStatus,
    actorId: row.actor_id,
    actorKind: (row.actor_kind as ActorKind | null) ?? null,
    reason: row.reason,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
  };
}

export class SqliteHandoffRepository implements IHandoffRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when transaction already aborted
      }
      throw error;
    }
  }

  public upsertPrincipal(principal: ActorPrincipal): ActorPrincipal {
    try {
      this.db
        .prepare(
          `INSERT INTO agent_principals (
            actor_id, actor_kind, display_name, scopes_json, capabilities_json,
            session_id, issued_at, expires_at, revoked_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(actor_id) DO UPDATE SET
            actor_kind = excluded.actor_kind,
            display_name = excluded.display_name,
            scopes_json = excluded.scopes_json,
            capabilities_json = excluded.capabilities_json,
            session_id = excluded.session_id,
            issued_at = excluded.issued_at,
            expires_at = excluded.expires_at,
            revoked_at = excluded.revoked_at,
            metadata_json = excluded.metadata_json`,
        )
        .run(
          principal.actorId,
          principal.actorKind,
          principal.displayName,
          JSON.stringify(principal.scopes),
          JSON.stringify(principal.capabilities),
          principal.sessionId,
          principal.issuedAt,
          principal.expiresAt,
          principal.revokedAt,
          JSON.stringify(principal.metadata),
        );
      return principal;
    } catch (error) {
      throw new StorageError(`Failed to upsert principal '${principal.actorId}'`, {
        details: { actorId: principal.actorId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findPrincipal(actorId: string): ActorPrincipal | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM agent_principals WHERE actor_id = ?")
        .get(actorId) as unknown as PrincipalRow | undefined;
      return row ? mapPrincipal(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find principal '${actorId}'`, {
        details: { actorId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listPrincipals(kind?: ActorKind): ActorPrincipal[] {
    try {
      const rows = (kind
        ? this.db
            .prepare("SELECT * FROM agent_principals WHERE actor_kind = ? ORDER BY actor_id ASC")
            .all(kind)
        : this.db
            .prepare("SELECT * FROM agent_principals ORDER BY actor_id ASC")
            .all()) as unknown as PrincipalRow[];
      return rows.map(mapPrincipal);
    } catch (error) {
      throw new StorageError("Failed to list actor principals", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public revokePrincipal(
    actorId: string,
    revokedAt = new Date().toISOString(),
  ): ActorPrincipal | null {
    try {
      this.db
        .prepare("UPDATE agent_principals SET revoked_at = ? WHERE actor_id = ?")
        .run(revokedAt, actorId);
      return this.findPrincipal(actorId);
    } catch (error) {
      throw new StorageError(`Failed to revoke principal '${actorId}'`, {
        details: { actorId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public createApprovalGovernance(record: ApprovalGovernanceRecord): ApprovalGovernanceRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO approval_governance (
            approval_id, risk_level, requires_human_only, requester_actor_id,
            requester_actor_kind, decider_actor_kind, content_digest, nonce,
            expires_at, consumed_at, consumed_by, revalidated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.approvalId,
          record.riskLevel,
          record.requiresHumanOnly ? 1 : 0,
          record.requesterActorId,
          record.requesterActorKind,
          record.deciderActorKind,
          record.contentDigest,
          record.nonce,
          record.expiresAt,
          record.consumedAt,
          record.consumedBy,
          record.revalidatedAt,
        );
      return record;
    } catch (error) {
      throw new StorageError(`Failed to create approval governance '${record.approvalId}'`, {
        details: { approvalId: record.approvalId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findApprovalGovernance(approvalId: string): ApprovalGovernanceRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM approval_governance WHERE approval_id = ?")
        .get(approvalId) as unknown as GovernanceRow | undefined;
      return row ? mapGovernance(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find approval governance '${approvalId}'`, {
        details: { approvalId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public recordApprovalDeciderKind(approvalId: string, deciderKind: ActorKind | null): void {
    try {
      this.db
        .prepare("UPDATE approval_governance SET decider_actor_kind = ? WHERE approval_id = ?")
        .run(deciderKind, approvalId);
    } catch (error) {
      throw new StorageError(`Failed to update approval decider kind '${approvalId}'`, {
        details: { approvalId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public consumeApprovalGovernance(params: {
    approvalId: string;
    consumedBy: string;
    consumedAt: string;
  }): boolean {
    try {
      const res = this.db
        .prepare(
          `UPDATE approval_governance
           SET consumed_at = ?, consumed_by = ?, revalidated_at = ?
           WHERE approval_id = ? AND consumed_at IS NULL`,
        )
        .run(params.consumedAt, params.consumedBy, params.consumedAt, params.approvalId);
      return Number(res.changes) === 1;
    } catch (error) {
      throw new StorageError(`Failed to consume approval '${params.approvalId}'`, {
        details: { approvalId: params.approvalId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  private insertTransitionRaw(transition: HandoffTransitionRecord): void {
    this.db
      .prepare(
        `INSERT INTO agent_handoff_transitions (
          transition_id, order_id, correlation_id, from_status, to_status,
          actor_id, actor_kind, reason, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        transition.transitionId,
        transition.orderId,
        transition.correlationId,
        transition.fromStatus,
        transition.toStatus,
        transition.actorId,
        transition.actorKind,
        transition.reason,
        JSON.stringify(transition.metadata),
        transition.createdAt,
      );
  }

  public createWorkOrder(
    order: WorkOrderRecord,
    initialTransition: HandoffTransitionRecord,
  ): WorkOrderRecord {
    try {
      return this.runInTransaction(() => {
        this.db
          .prepare(
            `INSERT INTO agent_work_orders (
              order_id, project_id, correlation_id, parent_order_id, idempotency_key,
              created_by, assigned_to, objective, scope_json, constraints_json,
              acceptance_criteria_json, context_summary, dependencies_json,
              risk_level, requested_capabilities_json, status,
              review_cycle_count, max_review_cycles, closure_summary,
              created_at, updated_at, closed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            order.orderId,
            order.projectId,
            order.correlationId,
            order.parentOrderId,
            order.idempotencyKey,
            order.createdBy,
            order.assignedTo,
            order.objective,
            JSON.stringify(order.scope),
            JSON.stringify(order.constraints),
            JSON.stringify(order.acceptanceCriteria),
            order.contextSummary,
            JSON.stringify(order.dependencies),
            order.riskLevel,
            JSON.stringify(order.requestedCapabilities),
            order.status,
            order.reviewCycleCount,
            order.maxReviewCycles,
            order.closureSummary,
            order.createdAt,
            order.updatedAt,
            order.closedAt,
          );
        this.insertTransitionRaw(initialTransition);
        return order;
      });
    } catch (error) {
      throw new StorageError(`Failed to create work order '${order.orderId}'`, {
        details: { orderId: order.orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findWorkOrderById(orderId: string): WorkOrderRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM agent_work_orders WHERE order_id = ?")
        .get(orderId) as unknown as WorkOrderRow | undefined;
      return row ? mapWorkOrder(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find work order '${orderId}'`, {
        details: { orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findWorkOrderByIdempotencyKey(idempotencyKey: string): WorkOrderRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM agent_work_orders WHERE idempotency_key = ?")
        .get(idempotencyKey) as unknown as WorkOrderRow | undefined;
      return row ? mapWorkOrder(row) : null;
    } catch (error) {
      throw new StorageError("Failed to find work order by idempotency key", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listWorkOrders(filter: WorkOrderQueryFilter = {}): WorkOrderRecord[] {
    try {
      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (filter.projectId) {
        clauses.push("project_id = ?");
        params.push(filter.projectId);
      }
      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      if (filter.assignedTo) {
        clauses.push("assigned_to = ?");
        params.push(filter.assignedTo);
      }
      if (filter.correlationId) {
        clauses.push("correlation_id = ?");
        params.push(filter.correlationId);
      }
      if (filter.parentOrderId) {
        clauses.push("parent_order_id = ?");
        params.push(filter.parentOrderId);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(filter.limit ?? 100);

      const rows = this.db
        .prepare(`SELECT * FROM agent_work_orders ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as unknown as WorkOrderRow[];
      return rows.map(mapWorkOrder);
    } catch (error) {
      throw new StorageError("Failed to list work orders", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listChildOrders(parentOrderId: string): WorkOrderRecord[] {
    return this.listWorkOrders({ parentOrderId, limit: 200 });
  }

  private updateWorkOrderRaw(
    order: WorkOrderRecord,
    cas?: { expectedFromStatus?: WorkOrderStatus; expectedReviewCycleCount?: number },
  ): void {
    const clauses = ["order_id = ?"];
    const whereParams: Array<string | number> = [order.orderId];
    if (cas?.expectedFromStatus) {
      clauses.push("status = ?");
      whereParams.push(cas.expectedFromStatus);
    }
    if (cas?.expectedReviewCycleCount !== undefined) {
      clauses.push("review_cycle_count = ?");
      whereParams.push(cas.expectedReviewCycleCount);
    }

    const res = this.db
      .prepare(
        `UPDATE agent_work_orders SET
          assigned_to = ?,
          objective = ?,
          scope_json = ?,
          constraints_json = ?,
          acceptance_criteria_json = ?,
          context_summary = ?,
          dependencies_json = ?,
          risk_level = ?,
          requested_capabilities_json = ?,
          status = ?,
          review_cycle_count = ?,
          max_review_cycles = ?,
          closure_summary = ?,
          updated_at = ?,
          closed_at = ?
        WHERE ${clauses.join(" AND ")}`,
      )
      .run(
        order.assignedTo,
        order.objective,
        JSON.stringify(order.scope),
        JSON.stringify(order.constraints),
        JSON.stringify(order.acceptanceCriteria),
        order.contextSummary,
        JSON.stringify(order.dependencies),
        order.riskLevel,
        JSON.stringify(order.requestedCapabilities),
        order.status,
        order.reviewCycleCount,
        order.maxReviewCycles,
        order.closureSummary,
        order.updatedAt,
        order.closedAt,
        ...whereParams,
      );
    if (Number(res.changes) === 0) {
      throw new HandoffError(
        `Concurrent modification conflict or missing WorkOrder '${order.orderId}'`,
        { details: { orderId: order.orderId, conflict: true } },
      );
    }
  }

  public updateWorkOrderWithTransition(
    order: WorkOrderRecord,
    transition: HandoffTransitionRecord,
    expectedFromStatus?: WorkOrderStatus,
  ): WorkOrderRecord {
    try {
      return this.runInTransaction(() => {
        this.updateWorkOrderRaw(order, { expectedFromStatus });
        this.insertTransitionRaw(transition);
        return order;
      });
    } catch (error) {
      if (error instanceof HandoffError) {
        throw error;
      }
      throw new StorageError(`Failed to update work order '${order.orderId}'`, {
        details: { orderId: order.orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public createRunReceipt(receipt: RunReceiptRecord): RunReceiptRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO agent_run_receipts (
            receipt_id, order_id, correlation_id, actor_id, branch,
            start_commit, end_commit, changed_files_json, commands_executed_json,
            tests_executed_json, results_summary, errors_json, duration_ms,
            log_refs_json, evidence_refs_json, checks_passed, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          receipt.receiptId,
          receipt.orderId,
          receipt.correlationId,
          receipt.actorId,
          receipt.branch,
          receipt.startCommit,
          receipt.endCommit,
          JSON.stringify(receipt.changedFiles),
          JSON.stringify(receipt.commandsExecuted),
          JSON.stringify(receipt.testsExecuted),
          receipt.resultsSummary,
          JSON.stringify(receipt.errors),
          receipt.durationMs,
          JSON.stringify(receipt.logRefs),
          JSON.stringify(receipt.evidenceRefs),
          receipt.checksPassed ? 1 : 0,
          receipt.createdAt,
        );
      return receipt;
    } catch (error) {
      throw new StorageError(`Failed to record run receipt '${receipt.receiptId}'`, {
        details: { receiptId: receipt.receiptId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listRunReceipts(orderId: string): RunReceiptRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM agent_run_receipts WHERE order_id = ? ORDER BY created_at DESC, rowid DESC",
        )
        .all(orderId) as unknown as RunReceiptRow[];
      return rows.map(mapReceipt);
    } catch (error) {
      throw new StorageError(`Failed to list run receipts for order '${orderId}'`, {
        details: { orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public createReviewVerdictWithOrderUpdate(params: {
    verdict: ReviewVerdictRecord;
    updatedOrder: WorkOrderRecord;
    transition: HandoffTransitionRecord;
    expectedFromStatus?: WorkOrderStatus;
    expectedReviewCycleCount?: number;
  }): ReviewVerdictRecord {
    try {
      return this.runInTransaction(() => {
        this.updateWorkOrderRaw(params.updatedOrder, {
          expectedFromStatus: params.expectedFromStatus,
          expectedReviewCycleCount: params.expectedReviewCycleCount,
        });
        this.db
          .prepare(
            `INSERT INTO agent_review_verdicts (
              verdict_id, order_id, receipt_id, correlation_id, reviewer_id,
              reviewer_kind, outcome, evaluated_criteria_json, findings_json,
              risks_json, justification, requires_reexecution, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            params.verdict.verdictId,
            params.verdict.orderId,
            params.verdict.receiptId,
            params.verdict.correlationId,
            params.verdict.reviewerId,
            params.verdict.reviewerKind,
            params.verdict.outcome,
            JSON.stringify(params.verdict.evaluatedCriteria),
            JSON.stringify(params.verdict.findings),
            JSON.stringify(params.verdict.risks),
            params.verdict.justification,
            params.verdict.requiresReexecution ? 1 : 0,
            params.verdict.createdAt,
          );
        this.insertTransitionRaw(params.transition);
        return params.verdict;
      });
    } catch (error) {
      if (error instanceof HandoffError) {
        throw error;
      }
      throw new StorageError(`Failed to record review verdict '${params.verdict.verdictId}'`, {
        details: { verdictId: params.verdict.verdictId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listReviewVerdicts(orderId: string): ReviewVerdictRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM agent_review_verdicts WHERE order_id = ? ORDER BY created_at DESC, rowid DESC",
        )
        .all(orderId) as unknown as ReviewVerdictRow[];
      return rows.map(mapVerdict);
    } catch (error) {
      throw new StorageError(`Failed to list review verdicts for order '${orderId}'`, {
        details: { orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listTransitions(orderId: string): HandoffTransitionRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM agent_handoff_transitions WHERE order_id = ? ORDER BY created_at ASC, rowid ASC",
        )
        .all(orderId) as unknown as TransitionRow[];
      return rows.map(mapTransition);
    } catch (error) {
      throw new StorageError(`Failed to list transitions for order '${orderId}'`, {
        details: { orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public linkWorkItem(link: WorkOrderWorkItemLink): WorkOrderWorkItemLink {
    try {
      const existingOrder = this.findOrderIdByWorkId(link.workId);
      if (existingOrder && existingOrder !== link.orderId) {
        throw new HandoffError(
          `WorkItem '${link.workId}' is already owned by WorkOrder '${existingOrder}' and cannot be linked to '${link.orderId}'`,
          {
            details: { workId: link.workId, existingOrderId: existingOrder, orderId: link.orderId },
          },
        );
      }
      this.db
        .prepare(
          `INSERT INTO work_order_work_items (order_id, work_id, link_role, linked_by, linked_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(order_id, work_id) DO UPDATE SET
             link_role = excluded.link_role`,
        )
        .run(link.orderId, link.workId, link.linkRole, link.linkedBy, link.linkedAt);
      return link;
    } catch (error) {
      if (error instanceof HandoffError) {
        throw error;
      }
      throw new StorageError(
        `Failed to link WorkItem '${link.workId}' to WorkOrder '${link.orderId}'`,
        {
          details: {
            orderId: link.orderId,
            workId: link.workId,
            sqliteBusy: isSqliteBusyError(error),
          },
          cause: error,
        },
      );
    }
  }

  public unlinkWorkItem(orderId: string, workId: string): boolean {
    try {
      const res = this.db
        .prepare("DELETE FROM work_order_work_items WHERE order_id = ? AND work_id = ?")
        .run(orderId, workId);
      return Number(res.changes) > 0;
    } catch (error) {
      throw new StorageError(`Failed to unlink WorkItem '${workId}' from WorkOrder '${orderId}'`, {
        details: { orderId, workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listWorkItemLinks(orderId: string): WorkOrderWorkItemLink[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT order_id, work_id, link_role, linked_by, linked_at FROM work_order_work_items WHERE order_id = ? ORDER BY linked_at ASC, rowid ASC",
        )
        .all(orderId) as unknown as Array<{
        order_id: string;
        work_id: string;
        link_role: string;
        linked_by: string;
        linked_at: string;
      }>;
      return rows.map((r) => ({
        orderId: r.order_id,
        workId: r.work_id,
        linkRole: r.link_role as WorkOrderWorkItemLinkRole,
        linkedBy: r.linked_by,
        linkedAt: r.linked_at,
      }));
    } catch (error) {
      throw new StorageError(`Failed to list linked WorkItems for order '${orderId}'`, {
        details: { orderId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findOrderIdByWorkId(workId: string): string | null {
    try {
      const row = this.db
        .prepare("SELECT order_id FROM work_order_work_items WHERE work_id = ?")
        .get(workId) as { order_id: string } | undefined;
      return row?.order_id ?? null;
    } catch (error) {
      throw new StorageError(`Failed to resolve parent WorkOrder for WorkItem '${workId}'`, {
        details: { workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
