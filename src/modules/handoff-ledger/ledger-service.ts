import crypto from "node:crypto";
import { HandoffError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  ActorCapability,
  GovernanceRiskLevel,
  HandoffTransitionRecord,
  ReviewVerdictOutcome,
  ReviewVerdictRecord,
  RunReceiptRecord,
  WorkOrderDetails,
  WorkOrderRecord,
  WorkOrderStatus,
} from "../../kernel/stage6-types.js";
import type { IHandoffRepository, WorkOrderQueryFilter } from "../../storage/index.js";
import type { AuditService } from "../audit/index.js";
import { redactText } from "../security/index.js";
import type { ActorRegistry } from "./actor-registry.js";

export const RISK_RANK: Readonly<Record<GovernanceRiskLevel, number>> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

const CRITICAL_ORDER_PATTERNS =
  /\b(credential|vault|secret|token|private.?key|policy\.json|approval.?center|disable.?security|bypass.?policy|rm\s+-rf|format-volume|reset\s+--hard|force.?push)\b/i;

const HIGH_ORDER_PATTERNS =
  /\b(git\s+push|git\.push|git\s+merge|git\.merge|pull\s+request\s+merge|merge\s+into\s+main|expose|public\s+tunnel|0\.0\.0\.0|windows\s+startup|schtasks|registry|hkcu|delete\s+branch|permission\s+change)\b/i;

function classifyWorkOrderMinimumRisk(params: {
  objective: string;
  scope: readonly string[];
  requestedCapabilities: readonly string[];
}): GovernanceRiskLevel {
  const combined = `${params.objective} ${params.scope.join(" ")} ${params.requestedCapabilities.join(" ")}`;
  if (CRITICAL_ORDER_PATTERNS.test(combined)) {
    return "CRITICAL";
  }
  if (HIGH_ORDER_PATTERNS.test(combined)) {
    return "HIGH";
  }
  return "LOW";
}

function maxRiskLevel(a: GovernanceRiskLevel, b: GovernanceRiskLevel): GovernanceRiskLevel {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

export const DEFAULT_MAX_REVIEW_CYCLES = 3;

const ALLOWED_ORDER_TRANSITIONS: Readonly<Record<WorkOrderStatus, readonly WorkOrderStatus[]>> = {
  OPEN: ["ASSIGNED", "IN_PROGRESS", "CANCELLED", "ESCALATED_TO_HUMAN"],
  ASSIGNED: ["IN_PROGRESS", "CANCELLED", "ESCALATED_TO_HUMAN"],
  IN_PROGRESS: ["IN_REVIEW", "ESCALATED_TO_HUMAN", "CANCELLED"],
  IN_REVIEW: ["APPROVED", "CHANGES_REQUESTED", "ESCALATED_TO_HUMAN", "CANCELLED"],
  CHANGES_REQUESTED: ["IN_PROGRESS", "ESCALATED_TO_HUMAN", "CANCELLED"],
  APPROVED: ["CLOSED", "IN_PROGRESS", "ESCALATED_TO_HUMAN"],
  ESCALATED_TO_HUMAN: ["IN_PROGRESS", "APPROVED", "CLOSED", "CANCELLED"],
  CLOSED: [],
  CANCELLED: [],
};

export interface CreateWorkOrderInput {
  projectId?: string | null;
  correlationId?: string;
  parentOrderId?: string | null;
  idempotencyKey?: string | null;
  createdBy: string;
  assignedTo?: string | null;
  objective: string;
  scope?: string[];
  constraints?: string[];
  acceptanceCriteria: string[];
  contextSummary?: string;
  dependencies?: string[];
  riskLevel?: GovernanceRiskLevel;
  requestedCapabilities?: ActorCapability[];
  maxReviewCycles?: number;
}

export interface UpdateWorkOrderStatusInput {
  orderId: string;
  actorId: string;
  toStatus: WorkOrderStatus;
  assignedTo?: string | null;
  reason: string;
  contextSummary?: string;
  metadata?: Record<string, unknown>;
}

export interface RecordRunReceiptInput {
  orderId: string;
  actorId: string;
  branch?: string | null;
  startCommit?: string | null;
  endCommit?: string | null;
  changedFiles?: string[];
  commandsExecuted?: string[];
  testsExecuted?: string[];
  resultsSummary: string;
  errors?: string[];
  durationMs?: number;
  logRefs?: string[];
  evidenceRefs?: string[];
  checksPassed: boolean;
  submitForReview?: boolean;
}

export interface RecordReviewVerdictInput {
  orderId: string;
  receiptId?: string | null;
  reviewerId: string;
  outcome: ReviewVerdictOutcome;
  evaluatedCriteria: string[];
  findings?: string[];
  risks?: string[];
  justification: string;
  requiresReexecution?: boolean;
}

export interface CloseWorkOrderInput {
  orderId: string;
  actorId: string;
  closureSummary: string;
  humanEscalationOverride?: boolean;
}

export interface HandoffLedgerServiceOptions {
  repository: IHandoffRepository;
  actorRegistry: ActorRegistry;
  auditService?: AuditService;
  eventBus?: SynapseEventBus;
}

/**
 * Persistent Multi-Agent Handoff Ledger coordinating WorkOrders, RunReceipts,
 * ReviewVerdicts, immutable state transitions, 3-cycle circuit breaker, and
 * verifiable closure gates.
 */
export class HandoffLedgerService {
  private readonly repository: IHandoffRepository;
  private readonly actorRegistry: ActorRegistry;
  private readonly auditService?: AuditService;
  private readonly eventBus?: SynapseEventBus;

  constructor(options: HandoffLedgerServiceOptions) {
    this.repository = options.repository;
    this.actorRegistry = options.actorRegistry;
    this.auditService = options.auditService;
    this.eventBus = options.eventBus;
  }

  public createWorkOrder(input: CreateWorkOrderInput): WorkOrderRecord {
    const creator = this.actorRegistry.assertAuthorized({
      actorId: input.createdBy,
      requiredScope: "propose:workorder",
      requiredCapability: "synapse.workorder.create",
    });

    if (input.idempotencyKey?.trim()) {
      const existing = this.repository.findWorkOrderByIdempotencyKey(input.idempotencyKey.trim());
      if (existing) {
        return existing;
      }
    }

    const objective = redactText(input.objective.trim());
    if (!objective) {
      throw new ValidationError("WorkOrder objective cannot be empty");
    }

    const acceptanceCriteria = input.acceptanceCriteria
      .map((c) => redactText(c.trim()))
      .filter((c) => c.length > 0);
    if (acceptanceCriteria.length === 0) {
      throw new ValidationError("WorkOrder must declare at least one acceptance criterion");
    }

    if (input.parentOrderId) {
      const parent = this.repository.findWorkOrderById(input.parentOrderId);
      if (!parent) {
        throw new HandoffError(`Parent WorkOrder '${input.parentOrderId}' does not exist`);
      }
    }

    const requestedCapabilities = [...new Set(input.requestedCapabilities ?? [])];
    // Prevent non-HUMAN actors from requesting capabilities that include high-risk approval authority
    if (
      creator.actorKind !== "HUMAN" &&
      requestedCapabilities.includes("approval.decide.high_risk")
    ) {
      throw new PolicyDeniedError(
        `Scope elevation denied: actor '${creator.actorId}' cannot request 'approval.decide.high_risk' on a WorkOrder`,
      );
    }

    const now = new Date().toISOString();
    const orderId = `wo-${crypto.randomUUID().slice(0, 12)}`;
    const correlationId = input.correlationId?.trim() || `corr-${crypto.randomUUID().slice(0, 12)}`;
    const initialStatus: WorkOrderStatus = input.assignedTo?.trim() ? "ASSIGNED" : "OPEN";
    const maxReviewCycles = Math.max(
      1,
      Math.min(10, input.maxReviewCycles ?? DEFAULT_MAX_REVIEW_CYCLES),
    );

    const cleanedScope = (input.scope ?? []).map((s) => redactText(s.trim())).filter(Boolean);
    const serverMinRisk = classifyWorkOrderMinimumRisk({
      objective,
      scope: cleanedScope,
      requestedCapabilities,
    });
    const effectiveRiskLevel = maxRiskLevel(input.riskLevel ?? "MEDIUM", serverMinRisk);

    const order: WorkOrderRecord = {
      orderId,
      projectId: input.projectId ?? null,
      correlationId,
      parentOrderId: input.parentOrderId ?? null,
      idempotencyKey: input.idempotencyKey?.trim() || null,
      createdBy: creator.actorId,
      assignedTo: input.assignedTo?.trim() || null,
      objective,
      scope: cleanedScope,
      constraints: (input.constraints ?? []).map((c) => redactText(c.trim())).filter(Boolean),
      acceptanceCriteria,
      contextSummary: redactText((input.contextSummary ?? "").trim()),
      dependencies: (input.dependencies ?? []).map((d) => redactText(d.trim())).filter(Boolean),
      riskLevel: effectiveRiskLevel,
      requestedCapabilities,
      status: initialStatus,
      reviewCycleCount: 0,
      maxReviewCycles,
      closureSummary: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    };

    const initialTransition: HandoffTransitionRecord = {
      transitionId: crypto.randomUUID(),
      orderId,
      correlationId,
      fromStatus: null,
      toStatus: initialStatus,
      actorId: creator.actorId,
      actorKind: creator.actorKind,
      reason: "WorkOrder created",
      metadata: {
        assignedTo: order.assignedTo,
        riskLevel: order.riskLevel,
      },
      createdAt: now,
    };

    const created = this.repository.createWorkOrder(order, initialTransition);
    this.eventBus?.emit("handoff:order_updated", created);
    this.recordAudit("handoff.workorder.create", creator.actorId, {
      orderId: created.orderId,
      correlationId: created.correlationId,
      riskLevel: created.riskLevel,
      status: created.status,
    });
    return created;
  }

  public getWorkOrder(orderId: string): WorkOrderRecord | null {
    return this.repository.findWorkOrderById(orderId);
  }

  public getWorkOrderDetails(orderId: string): WorkOrderDetails | null {
    const order = this.repository.findWorkOrderById(orderId);
    if (!order) {
      return null;
    }
    return {
      order,
      receipts: this.repository.listRunReceipts(orderId),
      verdicts: this.repository.listReviewVerdicts(orderId),
      transitions: this.repository.listTransitions(orderId),
      childOrders: this.repository.listChildOrders(orderId),
    };
  }

  public listWorkOrders(filter?: WorkOrderQueryFilter): WorkOrderRecord[] {
    return this.repository.listWorkOrders(filter);
  }

  private assertOrderWriteAuthorized(actorId: string) {
    const actor = this.actorRegistry.resolveVerifiedPrincipal(actorId);
    if (actor.actorKind === "HUMAN") {
      return actor;
    }
    return this.actorRegistry.assertAuthorized({
      actorId: actor.actorId,
      requiredScope: "propose:workorder",
      requiredCapability: "synapse.workorder.update",
    });
  }

  public transitionWorkOrder(input: UpdateWorkOrderStatusInput): WorkOrderRecord {
    const actor = this.assertOrderWriteAuthorized(input.actorId);
    const existing = this.repository.findWorkOrderById(input.orderId);
    if (!existing) {
      throw new HandoffError(`WorkOrder '${input.orderId}' not found`);
    }

    if (input.toStatus === "CLOSED") {
      throw new HandoffError(
        "Direct status transition to CLOSED is forbidden; use closeWorkOrder() with verifiable closure criteria",
      );
    }

    // Only HUMAN can resolve ESCALATED_TO_HUMAN orders
    if (existing.status === "ESCALATED_TO_HUMAN" && actor.actorKind !== "HUMAN") {
      throw new PolicyDeniedError(
        `WorkOrder '${existing.orderId}' is ESCALATED_TO_HUMAN and can only be resumed or resolved by a HUMAN principal`,
      );
    }

    const allowed = ALLOWED_ORDER_TRANSITIONS[existing.status];
    if (!allowed.includes(input.toStatus)) {
      throw new HandoffError(
        `Invalid WorkOrder state transition: '${existing.status}' -> '${input.toStatus}'`,
        { details: { orderId: existing.orderId, from: existing.status, to: input.toStatus } },
      );
    }

    const now = new Date().toISOString();
    const updated: WorkOrderRecord = {
      ...existing,
      assignedTo: input.assignedTo !== undefined ? input.assignedTo : existing.assignedTo,
      contextSummary:
        input.contextSummary !== undefined
          ? redactText(input.contextSummary)
          : existing.contextSummary,
      status: input.toStatus,
      updatedAt: now,
    };

    const transition: HandoffTransitionRecord = {
      transitionId: crypto.randomUUID(),
      orderId: existing.orderId,
      correlationId: existing.correlationId,
      fromStatus: existing.status,
      toStatus: input.toStatus,
      actorId: actor.actorId,
      actorKind: actor.actorKind,
      reason: redactText(input.reason.trim() || `Transition to ${input.toStatus}`),
      metadata: input.metadata ?? {},
      createdAt: now,
    };

    const persisted = this.repository.updateWorkOrderWithTransition(
      updated,
      transition,
      existing.status,
    );
    this.eventBus?.emit("handoff:order_updated", persisted);
    this.recordAudit("handoff.workorder.transition", actor.actorId, {
      orderId: persisted.orderId,
      fromStatus: existing.status,
      toStatus: persisted.status,
    });
    return persisted;
  }

  public recordRunReceipt(input: RecordRunReceiptInput): RunReceiptRecord {
    const actor = this.assertOrderWriteAuthorized(input.actorId);
    const existing = this.repository.findWorkOrderById(input.orderId);
    if (!existing) {
      throw new HandoffError(`WorkOrder '${input.orderId}' not found`);
    }
    if (existing.status === "CLOSED" || existing.status === "CANCELLED") {
      throw new HandoffError(
        `Cannot record RunReceipt for terminal WorkOrder '${existing.orderId}' (${existing.status})`,
      );
    }

    const cleanSummary = redactText(input.resultsSummary.trim());
    if (!cleanSummary) {
      throw new ValidationError("RunReceipt resultsSummary cannot be empty");
    }
    const cleanErrors = (input.errors ?? []).map((e) => redactText(e.trim())).filter(Boolean);
    if (input.checksPassed && cleanErrors.length > 0) {
      throw new ValidationError(
        "Inconsistent RunReceipt: cannot set checksPassed=true while reporting execution errors",
      );
    }

    const now = new Date().toISOString();
    const receipt: RunReceiptRecord = {
      receiptId: `rcpt-${crypto.randomUUID().slice(0, 12)}`,
      orderId: existing.orderId,
      correlationId: existing.correlationId,
      actorId: actor.actorId,
      branch: input.branch ? redactText(input.branch) : null,
      startCommit: input.startCommit ?? null,
      endCommit: input.endCommit ?? null,
      changedFiles: (input.changedFiles ?? []).map((f) => redactText(f)),
      commandsExecuted: (input.commandsExecuted ?? []).map((c) => redactText(c)),
      testsExecuted: (input.testsExecuted ?? []).map((t) => redactText(t)),
      resultsSummary: cleanSummary,
      errors: cleanErrors,
      durationMs: Math.max(0, Math.round(input.durationMs ?? 0)),
      logRefs: (input.logRefs ?? []).map((l) => redactText(l)),
      evidenceRefs: (input.evidenceRefs ?? []).map((e) => redactText(e)),
      checksPassed: input.checksPassed,
      createdAt: now,
    };

    const created = this.repository.createRunReceipt(receipt);
    this.eventBus?.emit("handoff:receipt_recorded", created);

    if (input.submitForReview && existing.status !== "IN_REVIEW") {
      if (
        existing.status === "OPEN" ||
        existing.status === "ASSIGNED" ||
        existing.status === "CHANGES_REQUESTED"
      ) {
        this.transitionWorkOrder({
          orderId: existing.orderId,
          actorId: actor.actorId,
          toStatus: "IN_PROGRESS",
          reason: "Execution started prior to receipt submission",
        });
      }
      this.transitionWorkOrder({
        orderId: existing.orderId,
        actorId: actor.actorId,
        toStatus: "IN_REVIEW",
        reason: `RunReceipt '${created.receiptId}' submitted for review`,
        metadata: { receiptId: created.receiptId, checksPassed: created.checksPassed },
      });
    }

    this.recordAudit("handoff.receipt.record", actor.actorId, {
      orderId: existing.orderId,
      receiptId: created.receiptId,
      checksPassed: created.checksPassed,
    });
    return created;
  }

  public recordReviewVerdict(input: RecordReviewVerdictInput): {
    verdict: ReviewVerdictRecord;
    order: WorkOrderRecord;
    circuitBreakerTripped: boolean;
  } {
    const reviewer = this.actorRegistry.assertAuthorized({
      actorId: input.reviewerId,
      requiredScope: "review:workorder",
      requiredCapability: "synapse.workorder.review",
    });

    const existing = this.repository.findWorkOrderById(input.orderId);
    if (!existing) {
      throw new HandoffError(`WorkOrder '${input.orderId}' not found`);
    }
    if (existing.status === "CLOSED" || existing.status === "CANCELLED") {
      throw new HandoffError(
        `Cannot record ReviewVerdict on terminal WorkOrder '${existing.orderId}' (${existing.status})`,
      );
    }

    const receipts = this.repository.listRunReceipts(existing.orderId);
    const targetReceipt = input.receiptId
      ? receipts.find((r) => r.receiptId === input.receiptId)
      : receipts[0];

    // Prevent self-review: implementer cannot approve their own RunReceipt
    if (
      targetReceipt &&
      targetReceipt.actorId.trim().toLowerCase() === reviewer.actorId.trim().toLowerCase()
    ) {
      throw new PolicyDeniedError(
        `Self-review denied: actor '${reviewer.actorId}' cannot review their own RunReceipt '${targetReceipt.receiptId}'`,
        { details: { orderId: existing.orderId, reviewerId: reviewer.actorId } },
      );
    }

    // For HIGH / CRITICAL orders, only HUMAN may grant APPROVED verdict
    if (
      (existing.riskLevel === "HIGH" || existing.riskLevel === "CRITICAL") &&
      input.outcome === "APPROVED" &&
      reviewer.actorKind !== "HUMAN"
    ) {
      throw new PolicyDeniedError(
        `Human-only approval required: WorkOrder '${existing.orderId}' (${existing.riskLevel}) cannot be APPROVED by '${reviewer.actorKind}'`,
        { details: { orderId: existing.orderId, reviewerKind: reviewer.actorKind } },
      );
    }

    // Duplicate verdict guard: reject identical (orderId, receiptId, reviewerId, outcome) replay
    const existingVerdicts = this.repository.listReviewVerdicts(existing.orderId);
    const targetReceiptId = targetReceipt?.receiptId ?? null;
    const isDuplicateVerdict = existingVerdicts.some(
      (v) =>
        v.receiptId === targetReceiptId &&
        v.reviewerId.toLowerCase() === reviewer.actorId.toLowerCase() &&
        v.outcome === input.outcome,
    );
    if (isDuplicateVerdict) {
      throw new HandoffError(
        `Duplicate ReviewVerdict rejected: reviewer '${reviewer.actorId}' already recorded '${input.outcome}' for receipt '${targetReceiptId ?? "none"}' on WorkOrder '${existing.orderId}'`,
        { details: { orderId: existing.orderId, receiptId: targetReceiptId, duplicate: true } },
      );
    }

    const now = new Date().toISOString();
    const nextCycleCount = existing.reviewCycleCount + 1;
    let nextStatus: WorkOrderStatus;
    let circuitBreakerTripped = false;

    if (input.outcome === "APPROVED") {
      nextStatus = "APPROVED";
    } else if (nextCycleCount >= existing.maxReviewCycles) {
      nextStatus = "ESCALATED_TO_HUMAN";
      circuitBreakerTripped = true;
    } else {
      nextStatus = "CHANGES_REQUESTED";
    }

    const verdict: ReviewVerdictRecord = {
      verdictId: `verd-${crypto.randomUUID().slice(0, 12)}`,
      orderId: existing.orderId,
      receiptId: targetReceipt?.receiptId ?? null,
      correlationId: existing.correlationId,
      reviewerId: reviewer.actorId,
      reviewerKind: reviewer.actorKind,
      outcome: input.outcome,
      evaluatedCriteria: input.evaluatedCriteria.map((c) => redactText(c)),
      findings: (input.findings ?? []).map((f) => redactText(f)),
      risks: (input.risks ?? []).map((r) => redactText(r)),
      justification: redactText(input.justification.trim()),
      requiresReexecution: input.requiresReexecution ?? input.outcome !== "APPROVED",
      createdAt: now,
    };

    const updatedOrder: WorkOrderRecord = {
      ...existing,
      status: nextStatus,
      reviewCycleCount: nextCycleCount,
      updatedAt: now,
    };

    const transition: HandoffTransitionRecord = {
      transitionId: crypto.randomUUID(),
      orderId: existing.orderId,
      correlationId: existing.correlationId,
      fromStatus: existing.status,
      toStatus: nextStatus,
      actorId: reviewer.actorId,
      actorKind: reviewer.actorKind,
      reason: circuitBreakerTripped
        ? `Circuit breaker tripped after ${nextCycleCount}/${existing.maxReviewCycles} review cycles; escalated to HUMAN`
        : `ReviewVerdict '${verdict.outcome}': ${verdict.justification}`,
      metadata: {
        verdictId: verdict.verdictId,
        outcome: verdict.outcome,
        reviewCycleCount: nextCycleCount,
        circuitBreakerTripped,
      },
      createdAt: now,
    };

    this.repository.createReviewVerdictWithOrderUpdate({
      verdict,
      updatedOrder,
      transition,
      expectedFromStatus: existing.status,
      expectedReviewCycleCount: existing.reviewCycleCount,
    });

    this.eventBus?.emit("handoff:verdict_recorded", verdict);
    this.eventBus?.emit("handoff:order_updated", updatedOrder);
    this.recordAudit("handoff.verdict.record", reviewer.actorId, {
      orderId: existing.orderId,
      verdictId: verdict.verdictId,
      outcome: verdict.outcome,
      nextStatus,
      circuitBreakerTripped,
    });

    return { verdict, order: updatedOrder, circuitBreakerTripped };
  }

  /**
   * Verifiable closure gate: a WorkOrder CANNOT be closed merely by an agent message.
   * Requires:
   *  1. At least one RunReceipt with `checksPassed === true`
   *  2. At least one ReviewVerdict with `outcome === "APPROVED"` from an actor distinct from the RunReceipt actor
   *  3. For HIGH/CRITICAL orders, the APPROVED verdict must be from a HUMAN actor
   * (Alternatively, a HUMAN principal may explicitly close an ESCALATED_TO_HUMAN order with override.)
   */
  public closeWorkOrder(input: CloseWorkOrderInput): WorkOrderRecord {
    const actor = this.assertOrderWriteAuthorized(input.actorId);
    const existing = this.repository.findWorkOrderById(input.orderId);
    if (!existing) {
      throw new HandoffError(`WorkOrder '${input.orderId}' not found`);
    }
    if (existing.status === "CLOSED") {
      return existing;
    }

    const receipts = this.repository.listRunReceipts(existing.orderId);
    const verdicts = this.repository.listReviewVerdicts(existing.orderId);

    const allowHumanOverride =
      input.humanEscalationOverride === true &&
      existing.status === "ESCALATED_TO_HUMAN" &&
      actor.actorKind === "HUMAN";

    if (!allowHumanOverride) {
      // Receipts and verdicts are ordered newest-first; closure MUST bind to the latest RunReceipt and latest ReviewVerdict
      const latestReceipt = receipts[0];
      if (!latestReceipt?.checksPassed) {
        throw new HandoffError(
          `Closure gate rejected for '${existing.orderId}': latest RunReceipt must exist and have passing verification checks`,
        );
      }

      const latestVerdict = verdicts[0];
      if (latestVerdict?.outcome !== "APPROVED") {
        throw new HandoffError(
          `Closure gate rejected for '${existing.orderId}': latest ReviewVerdict must be APPROVED (not superseded by CHANGES_REQUESTED/REJECTED)`,
        );
      }

      if (latestVerdict.reviewerId.toLowerCase() === latestReceipt.actorId.toLowerCase()) {
        throw new HandoffError(
          `Closure gate rejected for '${existing.orderId}': latest APPROVED ReviewVerdict must come from an independent reviewer`,
        );
      }

      if (latestVerdict.receiptId && latestVerdict.receiptId !== latestReceipt.receiptId) {
        throw new HandoffError(
          `Closure gate rejected for '${existing.orderId}': APPROVED verdict references stale receipt '${latestVerdict.receiptId}' instead of latest receipt '${latestReceipt.receiptId}'`,
        );
      }

      if (
        (existing.riskLevel === "HIGH" || existing.riskLevel === "CRITICAL") &&
        latestVerdict.reviewerKind !== "HUMAN"
      ) {
        throw new PolicyDeniedError(
          `Closure gate rejected for '${existing.orderId}': ${existing.riskLevel} WorkOrder requires HUMAN approval verdict`,
        );
      }
    }

    const now = new Date().toISOString();
    const closedOrder: WorkOrderRecord = {
      ...existing,
      status: "CLOSED",
      closureSummary: redactText(input.closureSummary.trim() || "Verified closure criteria met"),
      updatedAt: now,
      closedAt: now,
    };

    const transition: HandoffTransitionRecord = {
      transitionId: crypto.randomUUID(),
      orderId: existing.orderId,
      correlationId: existing.correlationId,
      fromStatus: existing.status,
      toStatus: "CLOSED",
      actorId: actor.actorId,
      actorKind: actor.actorKind,
      reason: closedOrder.closureSummary ?? "Closed",
      metadata: {
        receiptCount: receipts.length,
        verdictCount: verdicts.length,
        humanOverride: allowHumanOverride,
      },
      createdAt: now,
    };

    const persisted = this.repository.updateWorkOrderWithTransition(
      closedOrder,
      transition,
      existing.status,
    );
    this.eventBus?.emit("handoff:order_updated", persisted);
    this.recordAudit("handoff.workorder.close", actor.actorId, {
      orderId: persisted.orderId,
      status: persisted.status,
    });
    return persisted;
  }

  private recordAudit(operation: string, actor: string, input: Record<string, unknown>): void {
    if (!this.auditService) {
      return;
    }
    const orderId = typeof input.orderId === "string" ? input.orderId : crypto.randomUUID();
    this.auditService.record({
      taskId: orderId,
      actor,
      operation,
      category: "system",
      input,
      workingDirectory: process.cwd(),
      policyLevel: "AUTO",
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      status: "COMPLETED",
    });
  }
}
