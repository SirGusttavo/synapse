import crypto from "node:crypto";
import {
  HandoffError,
  PolicyDeniedError,
  ValidationError,
  WorkError,
} from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { WorkApprovalRecord } from "../../kernel/stage3-types.js";
import type {
  ActorCapability,
  GovernanceRiskLevel,
  HandoffTransitionRecord,
  OperationalLifecycleEvent,
  OperationalLifecycleEventType,
  ReviewVerdictOutcome,
  ReviewVerdictRecord,
  RunReceiptRecord,
  WorkOrderProgressSummary,
  WorkOrderRecord,
  WorkOrderStatus,
  WorkOrderWorkItemLink,
  WorkOrderWorkItemLinkRole,
} from "../../kernel/stage6-types.js";
import type { WorkPriority } from "../../kernel/work-types.js";
import type { IHandoffRepository, WorkOrderQueryFilter } from "../../storage/index.js";
import type { AuditService } from "../audit/index.js";
import type { ActorRegistry, HandoffLedgerService } from "../handoff-ledger/index.js";
import type { IProjectRegistry } from "../project-registry/index.js";
import { redactText, redactValue } from "../security/index.js";
import type {
  ApprovalCenter,
  ResumeWorkResult,
  WorkEngine,
  WorkStatusSnapshot,
} from "../work-engine/index.js";

export interface WorkItemDecompositionSpec {
  title: string;
  objective?: string;
  description?: string;
  priority?: WorkPriority;
  linkRole?: WorkOrderWorkItemLinkRole;
  autoPlan?: boolean;
  constraints?: string[];
}

export interface CreateIntegratedWorkOrderInput {
  projectId?: string | null;
  parentOrderId?: string | null;
  correlationId?: string;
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
  /** Optional explicit WorkItem specs to create and link under this WorkOrder. */
  workItems?: WorkItemDecompositionSpec[];
  /** When true (default if projectId is provided and workItems omitted), creates one primary WorkItem. */
  createDefaultWorkItem?: boolean;
  autoPlan?: boolean;
}

export interface ExecuteWorkOrderOptions {
  /** Verified actor requesting or running the WorkOrder execution. */
  actorId: string;
  /** Actor recorded as the WorkEngine task runner (defaults to 'work-order-runner' so HUMAN owner can approve pending tasks without self-approval collision). */
  runnerActor?: string;
  providerId?: string;
  model?: string;
  maxTasksPerItem?: number;
  interactiveApproval?: boolean;
  signal?: AbortSignal;
}

export interface RecoverWorkOrderOptions extends ExecuteWorkOrderOptions {
  retryFailedTasks?: boolean;
}

export interface WorkOrderOperationalSnapshot {
  order: WorkOrderRecord;
  links: WorkOrderWorkItemLink[];
  workItems: WorkStatusSnapshot[];
  progress: WorkOrderProgressSummary;
  pendingApprovals: WorkApprovalRecord[];
  receipts: RunReceiptRecord[];
  verdicts: ReviewVerdictRecord[];
  transitions: HandoffTransitionRecord[];
  childOrders: WorkOrderRecord[];
  canClose: boolean;
  closureBlockers: string[];
}

export interface WorkOrderSummaryItem {
  order: WorkOrderRecord;
  progress: WorkOrderProgressSummary;
  pendingApprovalsCount: number;
  latestReceipt: RunReceiptRecord | null;
  latestVerdict: ReviewVerdictRecord | null;
  canClose: boolean;
}

export interface WorkOrderOrchestratorOptions {
  handoffRepository: IHandoffRepository;
  handoffLedger: HandoffLedgerService;
  actorRegistry: ActorRegistry;
  workEngine: WorkEngine;
  approvalCenter: ApprovalCenter;
  projectRegistry: IProjectRegistry;
  auditService?: AuditService;
  eventBus?: SynapseEventBus;
  workspaceDir?: string;
}

const TERMINAL_ORDER_STATUSES: ReadonlySet<WorkOrderStatus> = new Set(["CLOSED", "CANCELLED"]);
const TERMINAL_WORK_STATUSES: ReadonlySet<string> = new Set(["COMPLETED", "CANCELLED"]);

/**
 * Unified operational lifecycle bridge connecting Stage 6 HandoffLedger (WorkOrder / RunReceipt / ReviewVerdict)
 * with Stage 2/3 WorkEngine (WorkItem / WorkTask DAG / WorkRecoveryService) and ApprovalCenter,
 * without duplicating any underlying execution, policy, or approval authority.
 */
export class WorkOrderOrchestrator {
  private readonly activeExecutions = new Set<string>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(private readonly options: WorkOrderOrchestratorOptions) {
    this.wireEventBridge();
  }

  private wireEventBridge(): void {
    const bus = this.options.eventBus;
    if (!bus) return;

    // Bridge WorkEngine events to normalized operational:lifecycle events with parent WorkOrder linkage
    this.unsubscribers.push(
      bus.on("work:event", (ev) => {
        const orderId = this.options.handoffRepository.findOrderIdByWorkId(ev.workId);
        const order = orderId ? this.options.handoffRepository.findWorkOrderById(orderId) : null;
        const mapType: Partial<Record<typeof ev.eventType, OperationalLifecycleEventType>> = {
          PLAN_APPROVED: "PLANNING_COMPLETED",
          WORK_STARTED: "EXECUTION_STARTED",
          WORK_RESUMED: "RECOVERY_STARTED",
          TASK_COMPLETED: "PROGRESS_UPDATED",
          APPROVAL_REQUESTED: "APPROVAL_REQUESTED",
          APPROVAL_GRANTED: "APPROVAL_GRANTED",
          APPROVAL_DENIED: "APPROVAL_DENIED",
          TASK_INTERRUPTED: "EXECUTION_INTERRUPTED",
          WORK_FAILED: "EXECUTION_FAILED",
          TASK_FAILED: "EXECUTION_FAILED",
          WORK_COMPLETED: "PROGRESS_UPDATED",
          WORK_CANCELLED: "WORKORDER_CANCELLED",
        };
        const mapped = mapType[ev.eventType];
        if (!mapped) return;

        this.emitLifecycle({
          correlationId: order?.correlationId ?? null,
          workOrderId: order?.orderId ?? null,
          workItemId: ev.workId,
          taskId: ev.taskId,
          projectId: ev.projectId,
          actorId: ev.actor,
          eventType: mapped,
          summary: `${ev.eventType} on work ${ev.workId.slice(0, 8)}`,
          payload: {
            sourceEvent: ev.eventType,
            ...ev.payload,
          },
        });
      }),
      bus.on("approval:updated", (approval) => {
        const orderId = this.options.handoffRepository.findOrderIdByWorkId(approval.workId);
        const order = orderId ? this.options.handoffRepository.findWorkOrderById(orderId) : null;
        const eventType: OperationalLifecycleEventType =
          approval.status === "PENDING"
            ? "APPROVAL_REQUESTED"
            : approval.status === "APPROVED"
              ? "APPROVAL_GRANTED"
              : "APPROVAL_DENIED";
        this.emitLifecycle({
          correlationId: order?.correlationId ?? null,
          workOrderId: order?.orderId ?? null,
          workItemId: approval.workId,
          taskId: approval.taskId,
          projectId: approval.projectId,
          actorId: approval.decidedBy ?? approval.requestedBy,
          eventType,
          summary: `Approval ${approval.id.slice(0, 8)} ${approval.status} (${approval.operation})`,
          payload: {
            approvalId: approval.id,
            status: approval.status,
            operation: approval.operation,
          },
        });
      }),
    );
  }

  public dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
  }

  private emitLifecycle(input: {
    correlationId: string | null;
    workOrderId: string | null;
    workItemId: string | null;
    taskId: string | null;
    projectId: string | null;
    actorId: string;
    eventType: OperationalLifecycleEventType;
    summary: string;
    payload: Record<string, unknown>;
  }): OperationalLifecycleEvent {
    const ev: OperationalLifecycleEvent = {
      eventId: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      correlationId: input.correlationId,
      workOrderId: input.workOrderId,
      workItemId: input.workItemId,
      taskId: input.taskId,
      projectId: input.projectId,
      actorId: redactText(input.actorId),
      eventType: input.eventType,
      summary: redactText(input.summary),
      payload: redactValue(input.payload) as Record<string, unknown>,
    };
    this.options.eventBus?.emit("operational:lifecycle", ev);
    return ev;
  }

  private recordAudit(
    operation: string,
    actorId: string,
    input: Record<string, unknown>,
    status: "COMPLETED" | "DENIED" | "FAILED" = "COMPLETED",
    errorSummary: string | null = null,
  ): void {
    this.options.auditService?.record({
      taskId: `wo-orch-${crypto.randomUUID().slice(0, 10)}`,
      actor: actorId,
      operation,
      category: "system",
      workingDirectory: this.options.workspaceDir ?? process.cwd(),
      input: redactValue(input) as Record<string, unknown>,
      policyLevel: "AUTO",
      policyDecision: status === "DENIED" ? "DENIED" : "AUTO",
      approvalStatus: status === "DENIED" ? "denied" : "not_required",
      durationMs: 0,
      status,
      exitCode: status === "COMPLETED" ? 0 : 1,
      errorSummary: errorSummary ? redactText(errorSummary) : null,
    });
  }

  private assertProjectIsolation(order: WorkOrderRecord, scopedProjectId?: string): void {
    if (scopedProjectId && order.projectId !== scopedProjectId) {
      throw new PolicyDeniedError(
        `Project isolation violation: WorkOrder '${order.orderId}' belongs to project '${order.projectId ?? "none"}', not '${scopedProjectId}'`,
        {
          details: {
            orderId: order.orderId,
            orderProjectId: order.projectId,
            requestedProjectId: scopedProjectId,
          },
        },
      );
    }
  }

  public computeProgress(workItems: readonly WorkStatusSnapshot[]): WorkOrderProgressSummary {
    let completedWorkItems = 0;
    let activeWorkItems = 0;
    let blockedWorkItems = 0;
    let failedWorkItems = 0;
    let cancelledWorkItems = 0;
    let totalTasks = 0;
    let completedTasks = 0;
    let waitingApprovalTasks = 0;
    let failedTasks = 0;

    for (const snap of workItems) {
      const s = snap.work.status;
      if (s === "COMPLETED") completedWorkItems += 1;
      else if (s === "BLOCKED") blockedWorkItems += 1;
      else if (s === "FAILED") failedWorkItems += 1;
      else if (s === "CANCELLED") cancelledWorkItems += 1;
      else activeWorkItems += 1;

      for (const task of snap.tasks) {
        totalTasks += 1;
        if (task.status === "COMPLETED") completedTasks += 1;
        else if (task.status === "WAITING_APPROVAL") waitingApprovalTasks += 1;
        else if (task.status === "FAILED") failedTasks += 1;
      }
    }

    const totalWorkItems = workItems.length;
    const percentComplete =
      totalTasks > 0
        ? Math.round((completedTasks / totalTasks) * 100)
        : totalWorkItems > 0
          ? Math.round((completedWorkItems / totalWorkItems) * 100)
          : null;

    return {
      totalWorkItems,
      completedWorkItems,
      activeWorkItems,
      blockedWorkItems,
      failedWorkItems,
      cancelledWorkItems,
      totalTasks,
      completedTasks,
      waitingApprovalTasks,
      failedTasks,
      percentComplete,
    };
  }

  private computeClosureReadiness(params: {
    order: WorkOrderRecord;
    workItems: readonly WorkStatusSnapshot[];
    pendingApprovals: readonly WorkApprovalRecord[];
    receipts: readonly RunReceiptRecord[];
    verdicts: readonly ReviewVerdictRecord[];
  }): { canClose: boolean; closureBlockers: string[] } {
    const blockers: string[] = [];
    const { order, workItems, pendingApprovals, receipts, verdicts } = params;

    if (order.status === "CLOSED" || order.status === "CANCELLED") {
      blockers.push(`WorkOrder is already terminal (${order.status})`);
      return { canClose: false, closureBlockers: blockers };
    }

    if (pendingApprovals.length > 0) {
      blockers.push(`${pendingApprovals.length} pending human approval(s) remain unresolved`);
    }

    const incompleteItems = workItems.filter((w) => w.work.status !== "COMPLETED");
    if (incompleteItems.length > 0) {
      blockers.push(
        `${incompleteItems.length}/${workItems.length} linked WorkItem(s) are not COMPLETED`,
      );
    }

    const latestReceipt = receipts[0];
    if (!latestReceipt) {
      blockers.push("No RunReceipt recorded yet");
    } else if (!latestReceipt.checksPassed) {
      blockers.push(
        `Latest RunReceipt '${latestReceipt.receiptId}' did not pass verification checks`,
      );
    }

    const latestVerdict = verdicts[0];
    if (!latestVerdict) {
      blockers.push("No independent ReviewVerdict recorded yet");
    } else if (latestVerdict.outcome !== "APPROVED") {
      blockers.push(
        `Latest ReviewVerdict outcome is '${latestVerdict.outcome}' (requires APPROVED)`,
      );
    } else if (
      latestReceipt &&
      latestVerdict.receiptId &&
      latestVerdict.receiptId !== latestReceipt.receiptId
    ) {
      blockers.push("Latest APPROVED ReviewVerdict does not match the newest RunReceipt");
    }

    if (order.status !== "APPROVED" && order.status !== "ESCALATED_TO_HUMAN") {
      blockers.push(`WorkOrder status is '${order.status}' (must be APPROVED before closing)`);
    }

    return { canClose: blockers.length === 0, closureBlockers: blockers };
  }

  /**
   * Creates a governed WorkOrder via HandoffLedgerService and optionally decomposes it into
   * one or more linked, planned WorkItems via WorkEngine (preserving idempotency).
   */
  public async createWorkOrderWithWorkItems(
    input: CreateIntegratedWorkOrderInput,
  ): Promise<WorkOrderOperationalSnapshot> {
    if (input.projectId) {
      this.options.projectRegistry.getProjectOrThrow(input.projectId);
    }

    // Check idempotency before creating duplicate WorkItems
    const preexisting = input.idempotencyKey?.trim()
      ? this.options.handoffRepository.findWorkOrderByIdempotencyKey(input.idempotencyKey.trim())
      : null;

    const order = this.options.handoffLedger.createWorkOrder({
      projectId: input.projectId ?? null,
      parentOrderId: input.parentOrderId ?? null,
      correlationId: input.correlationId,
      idempotencyKey: input.idempotencyKey ?? null,
      createdBy: input.createdBy,
      assignedTo: input.assignedTo ?? null,
      objective: input.objective,
      scope: input.scope,
      constraints: input.constraints,
      acceptanceCriteria: input.acceptanceCriteria,
      contextSummary: input.contextSummary,
      dependencies: input.dependencies,
      riskLevel: input.riskLevel,
      requestedCapabilities: input.requestedCapabilities,
      maxReviewCycles: input.maxReviewCycles,
    });

    if (preexisting) {
      return this.getWorkOrderSnapshot(order.orderId);
    }

    this.emitLifecycle({
      correlationId: order.correlationId,
      workOrderId: order.orderId,
      workItemId: null,
      taskId: null,
      projectId: order.projectId,
      actorId: order.createdBy,
      eventType: "WORKORDER_CREATED",
      summary: `Created WorkOrder '${order.orderId}' (${order.riskLevel})`,
      payload: {
        status: order.status,
        riskLevel: order.riskLevel,
        assignedTo: order.assignedTo,
      },
    });

    const explicitSpecs = input.workItems ?? [];
    const shouldCreateDefault =
      explicitSpecs.length === 0 &&
      Boolean(order.projectId) &&
      (input.createDefaultWorkItem ?? true);

    const specsToCreate: WorkItemDecompositionSpec[] =
      explicitSpecs.length > 0
        ? explicitSpecs
        : shouldCreateDefault
          ? [
              {
                title: order.objective.slice(0, 120),
                objective: order.objective,
                description: order.contextSummary || order.acceptanceCriteria.join("; "),
                priority: order.riskLevel,
                linkRole: "PRIMARY",
                autoPlan: input.autoPlan ?? true,
                constraints: order.constraints,
              },
            ]
          : [];

    if (specsToCreate.length > 0 && !order.projectId) {
      throw new ValidationError(
        "projectId is required when creating WorkItems linked to a WorkOrder",
      );
    }

    const createdWorkIds: string[] = [];
    for (const spec of specsToCreate) {
      const work = this.options.workEngine.createWork({
        projectId: order.projectId as string,
        title: spec.title,
        objective: spec.objective ?? order.objective,
        description: spec.description ?? order.contextSummary,
        priority: spec.priority ?? order.riskLevel,
        actor: order.createdBy,
        metadata: {
          workOrderId: order.orderId,
          correlationId: order.correlationId,
          linkRole: spec.linkRole ?? "PRIMARY",
        },
      });

      this.options.handoffRepository.linkWorkItem({
        orderId: order.orderId,
        workId: work.id,
        linkRole: spec.linkRole ?? (createdWorkIds.length === 0 ? "PRIMARY" : "SUBTASK"),
        linkedBy: order.createdBy,
        linkedAt: new Date().toISOString(),
      });
      createdWorkIds.push(work.id);

      if (spec.autoPlan ?? input.autoPlan ?? true) {
        await this.options.workEngine.planWork(work.id, {
          actor: order.createdBy,
          constraints: spec.constraints ?? order.constraints,
        });
      }
    }

    if (createdWorkIds.length > 0) {
      this.emitLifecycle({
        correlationId: order.correlationId,
        workOrderId: order.orderId,
        workItemId: createdWorkIds[0] ?? null,
        taskId: null,
        projectId: order.projectId,
        actorId: order.createdBy,
        eventType: "WORKITEMS_CREATED",
        summary: `Created and linked ${createdWorkIds.length} WorkItem(s) to WorkOrder '${order.orderId}'`,
        payload: { workItemIds: createdWorkIds },
      });
    }

    this.recordAudit("workorder.create_integrated", order.createdBy, {
      orderId: order.orderId,
      projectId: order.projectId,
      workItemIds: createdWorkIds,
      riskLevel: order.riskLevel,
    });

    return this.getWorkOrderSnapshot(order.orderId);
  }

  /**
   * Creates and links a new WorkItem (or links an existing WorkItem) to a non-terminal WorkOrder,
   * enforcing strict same-project isolation.
   */
  public async addOrLinkWorkItem(params: {
    orderId: string;
    actorId: string;
    existingWorkId?: string;
    spec?: WorkItemDecompositionSpec;
    linkRole?: WorkOrderWorkItemLinkRole;
  }): Promise<{ link: WorkOrderWorkItemLink; workSnapshot: WorkStatusSnapshot }> {
    const actor = this.options.actorRegistry.resolveVerifiedPrincipal(params.actorId);
    const order = this.options.handoffLedger.getWorkOrder(params.orderId);
    if (!order) {
      throw new HandoffError(`WorkOrder '${params.orderId}' not found`);
    }
    if (TERMINAL_ORDER_STATUSES.has(order.status)) {
      throw new HandoffError(
        `Cannot link WorkItem to terminal WorkOrder '${order.orderId}' (${order.status})`,
      );
    }

    let workId: string;
    if (params.existingWorkId) {
      const existingSnap = this.options.workEngine.getWorkStatus(params.existingWorkId);
      if (order.projectId && existingSnap.work.projectId !== order.projectId) {
        throw new PolicyDeniedError(
          `Project isolation violation: WorkItem '${existingSnap.work.id}' belongs to project '${existingSnap.work.projectId}', not WorkOrder project '${order.projectId}'`,
        );
      }
      workId = existingSnap.work.id;
    } else if (params.spec) {
      if (!order.projectId) {
        throw new ValidationError(
          `WorkOrder '${order.orderId}' has no projectId; cannot create a project-scoped WorkItem`,
        );
      }
      const created = this.options.workEngine.createWork({
        projectId: order.projectId,
        title: params.spec.title,
        objective: params.spec.objective ?? order.objective,
        description: params.spec.description ?? order.contextSummary,
        priority: params.spec.priority ?? order.riskLevel,
        actor: actor.actorId,
        metadata: {
          workOrderId: order.orderId,
          correlationId: order.correlationId,
          linkRole: params.linkRole ?? params.spec.linkRole ?? "SUBTASK",
        },
      });
      if (params.spec.autoPlan ?? true) {
        await this.options.workEngine.planWork(created.id, {
          actor: actor.actorId,
          constraints: params.spec.constraints ?? order.constraints,
        });
      }
      workId = created.id;
    } else {
      throw new ValidationError("Either existingWorkId or spec must be provided");
    }

    const link = this.options.handoffRepository.linkWorkItem({
      orderId: order.orderId,
      workId,
      linkRole: params.linkRole ?? params.spec?.linkRole ?? "SUBTASK",
      linkedBy: actor.actorId,
      linkedAt: new Date().toISOString(),
    });

    this.emitLifecycle({
      correlationId: order.correlationId,
      workOrderId: order.orderId,
      workItemId: workId,
      taskId: null,
      projectId: order.projectId,
      actorId: actor.actorId,
      eventType: "WORKITEMS_CREATED",
      summary: `Linked WorkItem '${workId}' (${link.linkRole}) to WorkOrder '${order.orderId}'`,
      payload: { workId, linkRole: link.linkRole },
    });

    this.recordAudit("workorder.link_work_item", actor.actorId, {
      orderId: order.orderId,
      workId,
      linkRole: link.linkRole,
    });

    return {
      link,
      workSnapshot: this.options.workEngine.getWorkStatus(workId),
    };
  }

  public getWorkOrderSnapshot(
    orderId: string,
    opts?: { projectId?: string },
  ): WorkOrderOperationalSnapshot {
    const details = this.options.handoffLedger.getWorkOrderDetails(orderId);
    if (!details) {
      throw new HandoffError(`WorkOrder '${orderId}' not found`, { details: { orderId } });
    }
    this.assertProjectIsolation(details.order, opts?.projectId);

    const links = this.options.handoffRepository.listWorkItemLinks(orderId);
    const workItems: WorkStatusSnapshot[] = [];
    const pendingApprovals: WorkApprovalRecord[] = [];

    for (const link of links) {
      try {
        const snap = this.options.workEngine.getWorkStatus(link.workId);
        workItems.push(snap);
        const approvals = this.options.approvalCenter.listApprovals({
          workId: link.workId,
          status: "PENDING",
        });
        pendingApprovals.push(...approvals);
      } catch {
        // Skip orphaned link if work item was removed outside normal flow
      }
    }

    const progress = this.computeProgress(workItems);
    const readiness = this.computeClosureReadiness({
      order: details.order,
      workItems,
      pendingApprovals,
      receipts: details.receipts,
      verdicts: details.verdicts,
    });

    return {
      order: details.order,
      links,
      workItems,
      progress,
      pendingApprovals,
      receipts: details.receipts,
      verdicts: details.verdicts,
      transitions: details.transitions,
      childOrders: details.childOrders,
      canClose: readiness.canClose,
      closureBlockers: readiness.closureBlockers,
    };
  }

  public listWorkOrdersWithProgress(filter?: WorkOrderQueryFilter): WorkOrderSummaryItem[] {
    const orders = this.options.handoffLedger.listWorkOrders(filter);
    return orders.map((order) => {
      const snap = this.getWorkOrderSnapshot(order.orderId);
      return {
        order: snap.order,
        progress: snap.progress,
        pendingApprovalsCount: snap.pendingApprovals.length,
        latestReceipt: snap.receipts[0] ?? null,
        latestVerdict: snap.verdicts[0] ?? null,
        canClose: snap.canClose,
      };
    });
  }

  public findWorkOrderIdForWorkItem(workId: string): string | null {
    return this.options.handoffRepository.findOrderIdByWorkId(workId);
  }

  /**
   * Executes all eligible linked WorkItems through WorkEngine, enforcing duplicate-execution protection,
   * preserving ApprovalCenter gates, propagating failures/blocks, and submitting a verified RunReceipt
   * for independent review (IN_REVIEW) only when ALL linked WorkItems complete cleanly.
   * NEVER auto-closes or auto-approves a WorkOrder!
   */
  public async executeWorkOrder(
    orderId: string,
    options: ExecuteWorkOrderOptions,
  ): Promise<{
    snapshot: WorkOrderOperationalSnapshot;
    receipt: RunReceiptRecord | null;
    blockedOnApproval: boolean;
  }> {
    const actor = this.options.actorRegistry.resolveVerifiedPrincipal(options.actorId);
    const initial = this.getWorkOrderSnapshot(orderId);

    if (TERMINAL_ORDER_STATUSES.has(initial.order.status)) {
      throw new HandoffError(
        `Cannot execute terminal WorkOrder '${orderId}' (${initial.order.status})`,
      );
    }
    if (initial.order.status === "APPROVED") {
      throw new HandoffError(
        `WorkOrder '${orderId}' is already APPROVED; close it or transition back to IN_PROGRESS for rework`,
      );
    }
    if (initial.workItems.length === 0) {
      throw new WorkError(
        `WorkOrder '${orderId}' has no linked WorkItems to execute; create or link at least one WorkItem first`,
        { details: { orderId } },
      );
    }

    // Duplicate-execution protection: both in-process lock and persisted RUNNING check
    if (this.activeExecutions.has(orderId)) {
      throw new WorkError(
        `WorkOrder '${orderId}' is already executing; duplicate concurrent execution prevented`,
        { details: { orderId, conflict: true } },
      );
    }
    const alreadyRunning = initial.workItems.find((w) => w.work.status === "RUNNING");
    if (alreadyRunning) {
      throw new WorkError(
        `Linked WorkItem '${alreadyRunning.work.id}' is currently RUNNING (possibly interrupted); use recoverWorkOrder() instead of duplicate execution`,
        { details: { orderId, workId: alreadyRunning.work.id, conflict: true } },
      );
    }

    this.activeExecutions.add(orderId);
    const startedMs = Date.now();
    const runnerActor = options.runnerActor ?? "work-order-runner";
    let currentOrder = initial.order;

    try {
      // Transition OPEN / ASSIGNED / CHANGES_REQUESTED -> IN_PROGRESS
      if (
        currentOrder.status === "OPEN" ||
        currentOrder.status === "ASSIGNED" ||
        currentOrder.status === "CHANGES_REQUESTED"
      ) {
        currentOrder = this.options.handoffLedger.transitionWorkOrder({
          orderId,
          actorId: actor.actorId,
          toStatus: "IN_PROGRESS",
          reason: `Started orchestrated execution of ${initial.workItems.length} linked WorkItem(s)`,
        });
      }

      this.emitLifecycle({
        correlationId: currentOrder.correlationId,
        workOrderId: orderId,
        workItemId: null,
        taskId: null,
        projectId: currentOrder.projectId,
        actorId: actor.actorId,
        eventType: "EXECUTION_STARTED",
        summary: `Execution started for WorkOrder '${orderId}' (${initial.workItems.length} WorkItem(s))`,
        payload: { workItemIds: initial.workItems.map((w) => w.work.id) },
      });

      for (const itemSnap of initial.workItems) {
        if (options.signal?.aborted) {
          break;
        }
        const latestItem = this.options.workEngine.getWorkStatus(itemSnap.work.id);
        if (latestItem.work.status === "COMPLETED" || latestItem.work.status === "CANCELLED") {
          continue;
        }
        if (latestItem.work.status === "DRAFT") {
          await this.options.workEngine.planWork(latestItem.work.id, {
            actor: runnerActor,
            constraints: currentOrder.constraints,
          });
        }
        const runSnap = await this.options.workEngine.runWork(latestItem.work.id, {
          actor: runnerActor,
          providerId: options.providerId,
          model: options.model,
          maxTasks: options.maxTasksPerItem,
          interactiveApproval: options.interactiveApproval ?? false,
          signal: options.signal,
        });

        // Stop advancing sibling work items if a human approval gate or failure occurred
        if (runSnap.work.status === "BLOCKED" || runSnap.work.status === "FAILED") {
          break;
        }
      }

      const reconciled = this.reconcilePostExecution({
        orderId,
        actorId: actor.actorId,
        durationMs: Math.max(0, Date.now() - startedMs),
      });

      this.recordAudit("workorder.execute", actor.actorId, {
        orderId,
        status: reconciled.snapshot.order.status,
        blockedOnApproval: reconciled.blockedOnApproval,
        receiptId: reconciled.receipt?.receiptId ?? null,
      });

      return reconciled;
    } finally {
      this.activeExecutions.delete(orderId);
    }
  }

  /**
   * Recovers interrupted/paused/blocked linked WorkItems after a crash or restart via WorkEngine.resumeWork(),
   * preserving completed tasks (never replaying completed non-idempotent tasks) and reconciling WorkOrder state.
   */
  public async recoverWorkOrder(
    orderId: string,
    options: RecoverWorkOrderOptions,
  ): Promise<{
    snapshot: WorkOrderOperationalSnapshot;
    recoveries: ResumeWorkResult[];
    receipt: RunReceiptRecord | null;
    blockedOnApproval: boolean;
  }> {
    const actor = this.options.actorRegistry.resolveVerifiedPrincipal(options.actorId);
    const initial = this.getWorkOrderSnapshot(orderId);

    if (TERMINAL_ORDER_STATUSES.has(initial.order.status)) {
      throw new HandoffError(
        `Cannot recover terminal WorkOrder '${orderId}' (${initial.order.status})`,
      );
    }
    if (this.activeExecutions.has(orderId)) {
      throw new WorkError(
        `WorkOrder '${orderId}' is already executing; concurrent recovery prevented`,
        { details: { orderId, conflict: true } },
      );
    }

    this.activeExecutions.add(orderId);
    const startedMs = Date.now();
    const runnerActor = options.runnerActor ?? "work-order-runner";
    const recoveries: ResumeWorkResult[] = [];

    try {
      this.emitLifecycle({
        correlationId: initial.order.correlationId,
        workOrderId: orderId,
        workItemId: null,
        taskId: null,
        projectId: initial.order.projectId,
        actorId: actor.actorId,
        eventType: "RECOVERY_STARTED",
        summary: `Recovery started for WorkOrder '${orderId}'`,
        payload: { retryFailedTasks: Boolean(options.retryFailedTasks) },
      });

      if (
        initial.order.status === "OPEN" ||
        initial.order.status === "ASSIGNED" ||
        initial.order.status === "CHANGES_REQUESTED"
      ) {
        this.options.handoffLedger.transitionWorkOrder({
          orderId,
          actorId: actor.actorId,
          toStatus: "IN_PROGRESS",
          reason: "Resuming WorkOrder execution during recovery",
        });
      }

      for (const itemSnap of initial.workItems) {
        if (options.signal?.aborted) break;
        const latest = this.options.workEngine.getWorkStatus(itemSnap.work.id);
        if (latest.work.status === "COMPLETED" || latest.work.status === "CANCELLED") {
          continue;
        }
        if (latest.work.status === "DRAFT") {
          await this.options.workEngine.planWork(latest.work.id, {
            actor: runnerActor,
            constraints: initial.order.constraints,
          });
        }
        const res = await this.options.workEngine.resumeWork(latest.work.id, {
          actor: runnerActor,
          providerId: options.providerId,
          model: options.model,
          maxTasks: options.maxTasksPerItem,
          retryFailedTasks: options.retryFailedTasks,
          interactiveApproval: options.interactiveApproval ?? false,
          signal: options.signal,
        });
        recoveries.push(res);
        if (res.snapshot.work.status === "BLOCKED" || res.snapshot.work.status === "FAILED") {
          break;
        }
      }

      const reconciled = this.reconcilePostExecution({
        orderId,
        actorId: actor.actorId,
        durationMs: Math.max(0, Date.now() - startedMs),
      });

      this.recordAudit("workorder.recover", actor.actorId, {
        orderId,
        recoveredCount: recoveries.length,
        status: reconciled.snapshot.order.status,
        blockedOnApproval: reconciled.blockedOnApproval,
      });

      return { ...reconciled, recoveries };
    } finally {
      this.activeExecutions.delete(orderId);
    }
  }

  private reconcilePostExecution(params: {
    orderId: string;
    actorId: string;
    durationMs: number;
  }): {
    snapshot: WorkOrderOperationalSnapshot;
    receipt: RunReceiptRecord | null;
    blockedOnApproval: boolean;
  } {
    const snap = this.getWorkOrderSnapshot(params.orderId);
    const hasPendingApprovals = snap.pendingApprovals.length > 0;
    const anyBlocked = snap.workItems.some((w) => w.work.status === "BLOCKED");
    const anyFailed = snap.workItems.some((w) => w.work.status === "FAILED");
    const allCompleted =
      snap.workItems.length > 0 && snap.workItems.every((w) => w.work.status === "COMPLETED");

    // If waiting for human approval, keep WorkOrder IN_PROGRESS without fabricating a final receipt
    if (hasPendingApprovals || (anyBlocked && !anyFailed)) {
      return {
        snapshot: snap,
        receipt: null,
        blockedOnApproval: true,
      };
    }

    if (anyFailed) {
      const failedItems = snap.workItems.filter((w) => w.work.status === "FAILED");
      const errors = failedItems.flatMap((w) =>
        w.tasks
          .filter((t) => t.error)
          .map((t) => `${w.work.id}/${t.planTaskKey}: ${t.error?.message ?? "Task failed"}`),
      );
      const receipt = this.options.handoffLedger.recordRunReceipt({
        orderId: params.orderId,
        actorId: params.actorId,
        resultsSummary: `Execution failed in ${failedItems.length}/${snap.workItems.length} linked WorkItem(s).`,
        errors: errors.length > 0 ? errors : ["Linked WorkItem execution failed"],
        durationMs: params.durationMs,
        evidenceRefs: snap.workItems.map((w) => `work:${w.work.id}:${w.work.status}`),
        checksPassed: false,
        submitForReview: false,
      });
      this.emitLifecycle({
        correlationId: snap.order.correlationId,
        workOrderId: params.orderId,
        workItemId: failedItems[0]?.work.id ?? null,
        taskId: null,
        projectId: snap.order.projectId,
        actorId: params.actorId,
        eventType: "EXECUTION_FAILED",
        summary: `WorkOrder '${params.orderId}' recorded failing RunReceipt '${receipt.receiptId}'`,
        payload: { receiptId: receipt.receiptId, failedWorkIds: failedItems.map((w) => w.work.id) },
      });
      return {
        snapshot: this.getWorkOrderSnapshot(params.orderId),
        receipt,
        blockedOnApproval: false,
      };
    }

    if (allCompleted && snap.order.status === "IN_PROGRESS") {
      // Submit verifiable RunReceipt and transition to IN_REVIEW (NEVER auto-close!)
      const receipt = this.options.handoffLedger.recordRunReceipt({
        orderId: params.orderId,
        actorId: params.actorId,
        resultsSummary: `All ${snap.workItems.length} linked WorkItem(s) (${snap.progress.completedTasks}/${snap.progress.totalTasks} tasks) completed cleanly; ready for independent review.`,
        durationMs: params.durationMs,
        evidenceRefs: snap.workItems.map((w) => `work:${w.work.id}:COMPLETED`),
        checksPassed: true,
        submitForReview: true,
      });
      this.emitLifecycle({
        correlationId: snap.order.correlationId,
        workOrderId: params.orderId,
        workItemId: null,
        taskId: null,
        projectId: snap.order.projectId,
        actorId: params.actorId,
        eventType: "VERIFICATION_COMPLETED",
        summary: `All linked WorkItems completed for '${params.orderId}'; submitted RunReceipt '${receipt.receiptId}' for review`,
        payload: {
          receiptId: receipt.receiptId,
          completedWorkItems: snap.progress.completedWorkItems,
          completedTasks: snap.progress.completedTasks,
        },
      });
      return {
        snapshot: this.getWorkOrderSnapshot(params.orderId),
        receipt,
        blockedOnApproval: false,
      };
    }

    return {
      snapshot: snap,
      receipt: null,
      blockedOnApproval: false,
    };
  }

  /**
   * Safely cancels all non-terminal linked WorkItems via WorkEngine and transitions the WorkOrder to CANCELLED.
   */
  public cancelWorkOrder(params: {
    orderId: string;
    actorId: string;
    reason?: string;
  }): WorkOrderOperationalSnapshot {
    const actor = this.options.actorRegistry.resolveVerifiedPrincipal(params.actorId);
    const snap = this.getWorkOrderSnapshot(params.orderId);
    if (TERMINAL_ORDER_STATUSES.has(snap.order.status)) {
      throw new HandoffError(
        `WorkOrder '${params.orderId}' is already terminal (${snap.order.status})`,
      );
    }

    const cancelReason = params.reason?.trim() || `Cancelled with WorkOrder '${params.orderId}'`;
    const cancelledWorkIds: string[] = [];
    for (const item of snap.workItems) {
      if (!TERMINAL_WORK_STATUSES.has(item.work.status)) {
        this.options.workEngine.cancelWork(item.work.id, actor.actorId, cancelReason);
        cancelledWorkIds.push(item.work.id);
      }
    }

    this.options.handoffLedger.transitionWorkOrder({
      orderId: params.orderId,
      actorId: actor.actorId,
      toStatus: "CANCELLED",
      reason: cancelReason,
      metadata: { cancelledWorkIds },
    });

    this.emitLifecycle({
      correlationId: snap.order.correlationId,
      workOrderId: params.orderId,
      workItemId: null,
      taskId: null,
      projectId: snap.order.projectId,
      actorId: actor.actorId,
      eventType: "WORKORDER_CANCELLED",
      summary: `WorkOrder '${params.orderId}' cancelled (${cancelledWorkIds.length} WorkItem(s) cancelled)`,
      payload: { cancelledWorkIds, reason: cancelReason },
    });

    this.recordAudit("workorder.cancel", actor.actorId, {
      orderId: params.orderId,
      cancelledWorkIds,
      reason: cancelReason,
    });

    return this.getWorkOrderSnapshot(params.orderId);
  }

  /**
   * Records an independent ReviewVerdict via HandoffLedgerService and emits REVIEW_COMPLETED.
   */
  public submitReviewVerdict(input: {
    orderId: string;
    receiptId?: string | null;
    reviewerId: string;
    outcome: ReviewVerdictOutcome;
    evaluatedCriteria: string[];
    findings?: string[];
    risks?: string[];
    justification: string;
    requiresReexecution?: boolean;
  }): {
    verdict: ReviewVerdictRecord;
    snapshot: WorkOrderOperationalSnapshot;
    circuitBreakerTripped: boolean;
  } {
    const res = this.options.handoffLedger.recordReviewVerdict(input);
    this.emitLifecycle({
      correlationId: res.order.correlationId,
      workOrderId: res.order.orderId,
      workItemId: null,
      taskId: null,
      projectId: res.order.projectId,
      actorId: res.verdict.reviewerId,
      eventType: "REVIEW_COMPLETED",
      summary: `ReviewVerdict '${res.verdict.outcome}' recorded by ${res.verdict.reviewerId} for '${res.order.orderId}'`,
      payload: {
        verdictId: res.verdict.verdictId,
        outcome: res.verdict.outcome,
        receiptId: res.verdict.receiptId,
        nextStatus: res.order.status,
        circuitBreakerTripped: res.circuitBreakerTripped,
      },
    });
    return {
      verdict: res.verdict,
      snapshot: this.getWorkOrderSnapshot(res.order.orderId),
      circuitBreakerTripped: res.circuitBreakerTripped,
    };
  }

  /**
   * Closes a WorkOrder only when all linked WorkItems are COMPLETED (unless verified HUMAN escalation override),
   * and HandoffLedgerService's strict latest-receipt + independent-APPROVED-verdict gates pass.
   */
  public closeWorkOrder(input: {
    orderId: string;
    actorId: string;
    closureSummary: string;
    humanEscalationOverride?: boolean;
  }): WorkOrderOperationalSnapshot {
    const snap = this.getWorkOrderSnapshot(input.orderId);
    if (!input.humanEscalationOverride) {
      if (snap.pendingApprovals.length > 0) {
        throw new HandoffError(
          `Closure gate rejected for '${input.orderId}': ${snap.pendingApprovals.length} pending human approval(s) remain unresolved`,
        );
      }
      const incomplete = snap.workItems.filter((w) => w.work.status !== "COMPLETED");
      if (incomplete.length > 0) {
        throw new HandoffError(
          `Closure gate rejected for '${input.orderId}': ${incomplete.length}/${snap.workItems.length} linked WorkItem(s) are not COMPLETED`,
        );
      }
    }

    const closed = this.options.handoffLedger.closeWorkOrder(input);
    this.emitLifecycle({
      correlationId: closed.correlationId,
      workOrderId: closed.orderId,
      workItemId: null,
      taskId: null,
      projectId: closed.projectId,
      actorId: input.actorId,
      eventType: "WORKORDER_CLOSED",
      summary: `WorkOrder '${closed.orderId}' closed cleanly`,
      payload: {
        closureSummary: closed.closureSummary,
        closedAt: closed.closedAt,
      },
    });

    return this.getWorkOrderSnapshot(closed.orderId);
  }
}
