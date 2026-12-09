import type http from "node:http";
import { z } from "zod";
import { ApprovalDeniedError, ValidationError } from "../../kernel/errors.js";
import type { ActorCapability, WorkOrderStatus } from "../../kernel/stage6-types.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import {
  authorizeApiMutation,
  type LocalApiAuthContext,
  readJsonBody,
  recordApiMutationAudit,
  sendJson,
} from "./security.js";
import type { SseBroker } from "./sse.js";

const WorkItemSpecBodySchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    objective: z.string().trim().min(1).max(4_000).optional(),
    description: z.string().max(4_000).optional(),
    priority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
    linkRole: z.enum(["PRIMARY", "SUBTASK", "VERIFICATION"]).optional(),
    autoPlan: z.boolean().optional(),
    constraints: z.array(z.string().max(160)).max(20).optional(),
  })
  .strict();

const CreateWorkOrderBodySchema = z
  .object({
    projectId: z.string().trim().min(1).nullable().optional(),
    parentOrderId: z.string().trim().min(1).nullable().optional(),
    correlationId: z.string().trim().min(1).max(120).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).nullable().optional(),
    createdBy: z.string().trim().min(1).max(120).optional(),
    assignedTo: z.string().trim().min(1).max(120).nullable().optional(),
    objective: z.string().trim().min(1).max(4_000),
    scope: z.array(z.string().max(240)).max(40).optional(),
    constraints: z.array(z.string().max(240)).max(40).optional(),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(400)).min(1).max(30),
    contextSummary: z.string().max(8_000).optional(),
    dependencies: z.array(z.string().max(120)).max(30).optional(),
    riskLevel: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
    requestedCapabilities: z.array(z.string().max(80)).max(30).optional(),
    maxReviewCycles: z.number().int().min(1).max(10).optional(),
    workItems: z.array(WorkItemSpecBodySchema).max(20).optional(),
    createDefaultWorkItem: z.boolean().optional(),
    autoPlan: z.boolean().optional(),
  })
  .strict();

const LinkOrCreateWorkItemBodySchema = z
  .object({
    existingWorkId: z.string().trim().min(1).optional(),
    spec: WorkItemSpecBodySchema.optional(),
    linkRole: z.enum(["PRIMARY", "SUBTASK", "VERIFICATION"]).optional(),
  })
  .strict();

const ExecuteWorkOrderBodySchema = z
  .object({
    providerId: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    maxTasksPerItem: z.number().int().min(1).max(50).optional(),
    interactiveApproval: z.boolean().optional(),
  })
  .strict();

const RecoverWorkOrderBodySchema = z
  .object({
    providerId: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    maxTasksPerItem: z.number().int().min(1).max(50).optional(),
    retryFailedTasks: z.boolean().optional(),
    interactiveApproval: z.boolean().optional(),
  })
  .strict();

const CancelWorkOrderBodySchema = z
  .object({
    reason: z.string().max(500).optional(),
  })
  .strict();

const RecordReceiptBodySchema = z
  .object({
    branch: z.string().max(160).nullable().optional(),
    startCommit: z.string().max(64).nullable().optional(),
    endCommit: z.string().max(64).nullable().optional(),
    changedFiles: z.array(z.string().max(300)).max(200).optional(),
    commandsExecuted: z.array(z.string().max(400)).max(100).optional(),
    testsExecuted: z.array(z.string().max(400)).max(100).optional(),
    resultsSummary: z.string().trim().min(1).max(4_000),
    errors: z.array(z.string().max(500)).max(50).optional(),
    durationMs: z.number().int().min(0).max(86_400_000).optional(),
    logRefs: z.array(z.string().max(300)).max(50).optional(),
    evidenceRefs: z.array(z.string().max(300)).max(100).optional(),
    checksPassed: z.boolean(),
    submitForReview: z.boolean().optional(),
  })
  .strict();

const RecordReviewBodySchema = z
  .object({
    receiptId: z.string().trim().min(1).nullable().optional(),
    reviewerId: z.string().trim().min(1).max(120).optional(),
    outcome: z.enum(["APPROVED", "CHANGES_REQUESTED", "REJECTED"]),
    evaluatedCriteria: z.array(z.string().trim().min(1).max(400)).min(1).max(30),
    findings: z.array(z.string().max(500)).max(50).optional(),
    risks: z.array(z.string().max(500)).max(50).optional(),
    justification: z.string().trim().min(1).max(4_000),
    requiresReexecution: z.boolean().optional(),
  })
  .strict();

const CloseWorkOrderBodySchema = z
  .object({
    closureSummary: z.string().trim().min(1).max(4_000),
    humanEscalationOverride: z.boolean().optional(),
  })
  .strict();

function parseBody<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError("Invalid Stage 6 API request payload", {
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

const VALID_WORK_ORDER_STATUSES = new Set<WorkOrderStatus>([
  "OPEN",
  "ASSIGNED",
  "IN_PROGRESS",
  "IN_REVIEW",
  "CHANGES_REQUESTED",
  "APPROVED",
  "CLOSED",
  "ESCALATED_TO_HUMAN",
  "CANCELLED",
]);

/**
 * Governed Stage 6 / 6.4 HTTP API endpoints exposing WorkOrders, linked WorkItems,
 * execution, recovery, cancellation, RunReceipts, independent ReviewVerdicts, closure,
 * ActorRegistry read-only status, and SSE replay.
 *
 * Security invariants:
 * - Actor identity ALWAYS resolved server-side from `auth.actorId` (spoofing rejected with 403).
 * - Every mutation is audited via `recordApiMutationAudit`.
 * - Project isolation enforced on reads and writes when `?projectId=` is supplied.
 */
export async function handleStage6ApiRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  runtime: SynapseRuntime,
  sseBroker: SseBroker,
  auth: LocalApiAuthContext,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // --- Read-only Registered Actors ---
  if (method === "GET" && pathname === "/api/actors") {
    const actors = runtime.actorRegistry.listPrincipals().map((p) => ({
      actorId: p.actorId,
      actorKind: p.actorKind,
      displayName: p.displayName,
      scopes: p.scopes,
      capabilities: p.capabilities,
      issuedAt: p.issuedAt,
      expiresAt: p.expiresAt,
      revokedAt: p.revokedAt,
      active:
        p.revokedAt === null &&
        (p.expiresAt === null || Date.parse(p.expiresAt) > Date.now()),
    }));
    sendJson(res, 200, {
      currentActor: {
        actorId: auth.actorId,
        actorKind: auth.actorKind,
      },
      actors,
    });
    return true;
  }

  // --- SSE Event Replay (Reconnect State Recovery Helper) ---
  if (method === "GET" && pathname === "/api/events/replay") {
    const afterRaw = url.searchParams.get("afterEventId") ?? "0";
    const afterEventId = /^\d+$/.test(afterRaw) ? Number.parseInt(afterRaw, 10) : 0;
    const projectId = url.searchParams.get("projectId") ?? null;
    const workOrderId = url.searchParams.get("workOrderId") ?? null;
    const limitRaw = Number(url.searchParams.get("limit") ?? "200");
    const replay = sseBroker.getReplayEvents({
      afterEventId,
      projectId,
      workOrderId,
      limit: Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : 200,
    });
    sendJson(res, 200, replay);
    return true;
  }

  // --- WorkOrders Collection ---
  if (method === "GET" && pathname === "/api/workorders") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const statusParam = url.searchParams.get("status");
    const status =
      statusParam && VALID_WORK_ORDER_STATUSES.has(statusParam as WorkOrderStatus)
        ? (statusParam as WorkOrderStatus)
        : undefined;
    const assignedTo = url.searchParams.get("assignedTo") ?? undefined;
    const limitRaw = Number(url.searchParams.get("limit") ?? "100");
    const workOrders = runtime.workOrderOrchestrator.listWorkOrdersWithProgress({
      projectId,
      status,
      assignedTo,
      limit: Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 100,
    });
    sendJson(res, 200, { workOrders });
    return true;
  }

  if (method === "POST" && pathname === "/api/workorders") {
    const body = parseBody(CreateWorkOrderBodySchema, await readJsonBody(req));
    if (body.createdBy && body.createdBy !== auth.actorId) {
      throw new ApprovalDeniedError(
        `Identity spoofing denied: client-supplied createdBy '${body.createdBy}' cannot override authenticated principal '${auth.actorId}'`,
      );
    }
    const spec = {
      operation: "api.workorder.create",
      category: "system" as const,
      input: {
        projectId: body.projectId ?? null,
        objective: body.objective.slice(0, 120),
        riskLevel: body.riskLevel ?? "MEDIUM",
      },
    };
    authorizeApiMutation(runtime, auth, spec);
    const snapshot = await runtime.workOrderOrchestrator.createWorkOrderWithWorkItems({
      projectId: body.projectId ?? null,
      parentOrderId: body.parentOrderId ?? null,
      correlationId: body.correlationId,
      idempotencyKey: body.idempotencyKey ?? null,
      createdBy: auth.actorId,
      assignedTo: body.assignedTo ?? null,
      objective: body.objective,
      scope: body.scope,
      constraints: body.constraints,
      acceptanceCriteria: body.acceptanceCriteria,
      contextSummary: body.contextSummary,
      dependencies: body.dependencies,
      riskLevel: body.riskLevel,
      requestedCapabilities: body.requestedCapabilities as ActorCapability[] | undefined,
      maxReviewCycles: body.maxReviewCycles,
      workItems: body.workItems,
      createDefaultWorkItem: body.createDefaultWorkItem,
      autoPlan: body.autoPlan,
    });
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 201, { snapshot });
    return true;
  }

  // --- Single WorkOrder Detail ---
  const orderIdMatch = /^\/api\/workorders\/([^/]+)$/.exec(pathname);
  if (method === "GET" && orderIdMatch) {
    const orderId = decodeURIComponent(orderIdMatch[1] ?? "");
    const scopedProjectId = url.searchParams.get("projectId") ?? undefined;
    const snapshot = runtime.workOrderOrchestrator.getWorkOrderSnapshot(orderId, {
      projectId: scopedProjectId,
    });
    sendJson(res, 200, { snapshot });
    return true;
  }

  // --- Linked WorkItems under WorkOrder ---
  const orderWorkItemsMatch = /^\/api\/workorders\/([^/]+)\/work-items$/.exec(pathname);
  if (orderWorkItemsMatch) {
    const orderId = decodeURIComponent(orderWorkItemsMatch[1] ?? "");
    if (method === "GET") {
      const scopedProjectId = url.searchParams.get("projectId") ?? undefined;
      const snapshot = runtime.workOrderOrchestrator.getWorkOrderSnapshot(orderId, {
        projectId: scopedProjectId,
      });
      sendJson(res, 200, {
        orderId: snapshot.order.orderId,
        projectId: snapshot.order.projectId,
        links: snapshot.links,
        workItems: snapshot.workItems,
        progress: snapshot.progress,
        pendingApprovals: snapshot.pendingApprovals,
      });
      return true;
    }
    if (method === "POST") {
      const body = parseBody(LinkOrCreateWorkItemBodySchema, await readJsonBody(req));
      const spec = {
        operation: "api.workorder.add_work_item",
        category: "system" as const,
        input: {
          orderId,
          existingWorkId: body.existingWorkId ?? null,
          title: body.spec?.title ?? null,
          linkRole: body.linkRole ?? body.spec?.linkRole ?? "SUBTASK",
        },
      };
      authorizeApiMutation(runtime, auth, spec);
      const resLink = await runtime.workOrderOrchestrator.addOrLinkWorkItem({
        orderId,
        actorId: auth.actorId,
        existingWorkId: body.existingWorkId,
        spec: body.spec,
        linkRole: body.linkRole,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 201, {
        link: resLink.link,
        workSnapshot: resLink.workSnapshot,
        snapshot: runtime.workOrderOrchestrator.getWorkOrderSnapshot(orderId),
      });
      return true;
    }
  }

  // --- WorkOrder Lifecycle Actions ---
  const orderActionMatch =
    /^\/api\/workorders\/([^/]+)\/(execute|recover|cancel|receipts|review|close)$/.exec(pathname);
  if (method === "POST" && orderActionMatch) {
    const orderId = decodeURIComponent(orderActionMatch[1] ?? "");
    const action = orderActionMatch[2];
    const raw = await readJsonBody(req);

    if (action === "execute") {
      const body = parseBody(ExecuteWorkOrderBodySchema, raw);
      const spec = {
        operation: "api.workorder.execute",
        category: "system" as const,
        input: { orderId, providerId: body.providerId ?? null },
      };
      authorizeApiMutation(runtime, auth, spec);
      const result = await runtime.workOrderOrchestrator.executeWorkOrder(orderId, {
        actorId: auth.actorId,
        providerId: body.providerId,
        model: body.model,
        maxTasksPerItem: body.maxTasksPerItem,
        interactiveApproval: body.interactiveApproval ?? false,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 200, result);
      return true;
    }

    if (action === "recover") {
      const body = parseBody(RecoverWorkOrderBodySchema, raw);
      const spec = {
        operation: "api.workorder.recover",
        category: "system" as const,
        input: { orderId, retryFailedTasks: Boolean(body.retryFailedTasks) },
      };
      authorizeApiMutation(runtime, auth, spec);
      const result = await runtime.workOrderOrchestrator.recoverWorkOrder(orderId, {
        actorId: auth.actorId,
        providerId: body.providerId,
        model: body.model,
        maxTasksPerItem: body.maxTasksPerItem,
        retryFailedTasks: body.retryFailedTasks,
        interactiveApproval: body.interactiveApproval ?? false,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 200, result);
      return true;
    }

    if (action === "cancel") {
      const body = parseBody(CancelWorkOrderBodySchema, raw);
      const spec = {
        operation: "api.workorder.cancel",
        category: "system" as const,
        input: { orderId, reason: body.reason ?? null },
      };
      authorizeApiMutation(runtime, auth, spec);
      const snapshot = runtime.workOrderOrchestrator.cancelWorkOrder({
        orderId,
        actorId: auth.actorId,
        reason: body.reason,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 200, { snapshot });
      return true;
    }

    if (action === "receipts") {
      const body = parseBody(RecordReceiptBodySchema, raw);
      const spec = {
        operation: "api.workorder.record_receipt",
        category: "system" as const,
        input: { orderId, checksPassed: body.checksPassed },
      };
      authorizeApiMutation(runtime, auth, spec);
      const receipt = runtime.handoffLedger.recordRunReceipt({
        orderId,
        actorId: auth.actorId,
        branch: body.branch,
        startCommit: body.startCommit,
        endCommit: body.endCommit,
        changedFiles: body.changedFiles,
        commandsExecuted: body.commandsExecuted,
        testsExecuted: body.testsExecuted,
        resultsSummary: body.resultsSummary,
        errors: body.errors,
        durationMs: body.durationMs,
        logRefs: body.logRefs,
        evidenceRefs: body.evidenceRefs,
        checksPassed: body.checksPassed,
        submitForReview: body.submitForReview,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 201, {
        receipt,
        snapshot: runtime.workOrderOrchestrator.getWorkOrderSnapshot(orderId),
      });
      return true;
    }

    if (action === "review") {
      const body = parseBody(RecordReviewBodySchema, raw);
      if (body.reviewerId && body.reviewerId !== auth.actorId) {
        throw new ApprovalDeniedError(
          `Identity spoofing denied: client-supplied reviewerId '${body.reviewerId}' cannot override authenticated principal '${auth.actorId}'`,
        );
      }
      const existingOrder = runtime.handoffLedger.getWorkOrder(orderId);
      const requiresHuman =
        existingOrder?.riskLevel === "HIGH" || existingOrder?.riskLevel === "CRITICAL";
      const spec = {
        operation: "api.workorder.review",
        category: "system" as const,
        input: { orderId, outcome: body.outcome, receiptId: body.receiptId ?? null },
        requiresHumanHighRisk: requiresHuman && body.outcome === "APPROVED",
      };
      authorizeApiMutation(runtime, auth, spec);
      const result = runtime.workOrderOrchestrator.submitReviewVerdict({
        orderId,
        receiptId: body.receiptId ?? null,
        reviewerId: auth.actorId,
        outcome: body.outcome,
        evaluatedCriteria: body.evaluatedCriteria,
        findings: body.findings,
        risks: body.risks,
        justification: body.justification,
        requiresReexecution: body.requiresReexecution,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 201, result);
      return true;
    }

    if (action === "close") {
      const body = parseBody(CloseWorkOrderBodySchema, raw);
      const existingOrder = runtime.handoffLedger.getWorkOrder(orderId);
      const requiresHuman =
        body.humanEscalationOverride === true ||
        existingOrder?.riskLevel === "HIGH" ||
        existingOrder?.riskLevel === "CRITICAL";
      const spec = {
        operation: "api.workorder.close",
        category: "system" as const,
        input: { orderId, humanEscalationOverride: Boolean(body.humanEscalationOverride) },
        requiresHumanHighRisk: requiresHuman,
      };
      authorizeApiMutation(runtime, auth, spec);
      const snapshot = runtime.workOrderOrchestrator.closeWorkOrder({
        orderId,
        actorId: auth.actorId,
        closureSummary: body.closureSummary,
        humanEscalationOverride: body.humanEscalationOverride,
      });
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 200, { snapshot });
      return true;
    }
  }

  return false;
}
