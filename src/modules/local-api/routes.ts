import type http from "node:http";
import { z } from "zod";
import {
  ApprovalDeniedError,
  LocalApiError,
  PolicyDeniedError,
  ValidationError,
} from "../../kernel/errors.js";
import type {
  MemoryCategory,
  MemoryOrigin,
  ProjectStatus,
  WorkItemStatus,
} from "../../kernel/work-types.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import { SaveProviderConfigSchema } from "../agent-gateway/index.js";
import { NaturalCommandInputSchema } from "../command-analyzer/index.js";
import { CreateMemoryInputSchema, UpdateMemoryInputSchema } from "../memory-store/index.js";
import { RegisterProjectInputSchema, UpdateProjectInputSchema } from "../project-registry/index.js";
import { isReservedInternalCredentialKey, redactText } from "../security/index.js";
import { handleStage4ApiRoute } from "./routes-stage4.js";
import { handleStage5ApiRoute } from "./routes-stage5.js";
import { handleStage6ApiRoute } from "./routes-stage6.js";
import { handleStage7ApiRoute } from "./routes-stage7.js";
import {
  authorizeApiMutation,
  type LocalApiAuthContext,
  readJsonBody,
  recordApiMutationAudit,
  sendJson,
} from "./security.js";
import type { SseBroker } from "./sse.js";

const CreateWorkBodySchema = z
  .object({
    projectId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(200),
    objective: z.string().trim().min(1).max(4_000),
    description: z.string().max(4_000).optional(),
    priority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
    autoPlan: z.boolean().optional(),
    constraints: z.array(z.string().max(120)).max(20).optional(),
  })
  .strict();

const PlanWorkBodySchema = z
  .object({
    strategyId: z.string().trim().min(1).optional(),
    constraints: z.array(z.string().max(120)).max(20).optional(),
  })
  .strict();

const RunOrResumeWorkBodySchema = z
  .object({
    maxTasks: z.number().int().min(1).max(50).optional(),
    providerId: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    retryFailedTasks: z.boolean().optional(),
    interactiveApproval: z.boolean().optional(),
  })
  .strict();

const ReasonBodySchema = z
  .object({
    reason: z.string().max(500).optional(),
    actor: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const ReconcileBodySchema = z
  .object({
    decision: z.enum(["retry", "skip", "fail", "cancel"]),
    note: z.string().max(500).optional(),
    actor: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const DecideApprovalBodySchema = z
  .object({
    decision: z.enum(["APPROVED", "DENIED"]),
    decidedBy: z.string().trim().min(1).max(120).optional(),
    note: z.string().max(500).optional(),
  })
  .strict();

const SaveCredentialBodySchema = z
  .object({
    key: z.string().trim().min(1).max(96),
    secret: z.string().min(1).max(4096),
    providerId: z.string().trim().max(64).nullable().optional(),
    label: z.string().trim().max(120).optional(),
  })
  .strict();

const SetDefaultProviderBodySchema = z
  .object({
    defaultModel: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

const CommitCommandProposalSchema = z
  .object({
    analysisId: z.string().trim().min(1),
    approved: z.boolean(),
    title: z.string().trim().max(200).optional(),
    actor: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const InvalidateMemoryBodySchema = z
  .object({
    projectId: z.string().trim().min(1),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

function parseBody<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError("Invalid API request payload", {
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

export async function handleApiRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  runtime: SynapseRuntime,
  sseBroker: SseBroker,
  auth: LocalApiAuthContext,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // --- SSE Real-time Observability (project/order scoped + Last-Event-ID replay) ---
  if (method === "GET" && pathname === "/api/events/stream") {
    const projectId = url.searchParams.get("projectId") ?? null;
    const workOrderId = url.searchParams.get("workOrderId") ?? null;
    const lastEventParam = url.searchParams.get("lastEventId");
    const lastEventId =
      lastEventParam && /^\d+$/.test(lastEventParam) ? Number.parseInt(lastEventParam, 10) : null;
    sseBroker.addClient(req, res, { projectId, workOrderId, lastEventId });
    return true;
  }

  // --- Overview Dashboard ---
  if (method === "GET" && pathname === "/api/overview") {
    const scopedProjectId = url.searchParams.get("projectId") ?? undefined;
    const projects = runtime.projectRegistry.listProjects({ includeArchived: true });
    const activeProjects = projects.filter((p) => p.status === "ACTIVE");
    const works = runtime.workEngine.listWorks({ projectId: scopedProjectId, limit: 100 });
    const pendingApprovals = runtime.approvalCenter.listPending(scopedProjectId);
    const providers = runtime.providerManager.listProviders();
    const recentAudit = runtime.queryAudit({ limit: 20 });
    const workOrders = runtime.workOrderOrchestrator.listWorkOrdersWithProgress({
      projectId: scopedProjectId,
      limit: 50,
    });
    const activeWorkOrders = workOrders.filter((wo) =>
      [
        "OPEN",
        "ASSIGNED",
        "IN_PROGRESS",
        "IN_REVIEW",
        "CHANGES_REQUESTED",
        "ESCALATED_TO_HUMAN",
      ].includes(wo.order.status),
    );
    const inReviewWorkOrders = workOrders.filter((wo) => wo.order.status === "IN_REVIEW");

    const worksByStatus: Record<string, number> = {};
    let pendingTasksCount = 0;
    for (const w of works) {
      worksByStatus[w.status] = (worksByStatus[w.status] ?? 0) + 1;
      if (["READY", "RUNNING", "PAUSED", "BLOCKED"].includes(w.status)) {
        const tasks = runtime.workRepository.listTasksByWork(w.id);
        pendingTasksCount += tasks.filter((t) =>
          ["PENDING", "READY", "RUNNING", "WAITING_APPROVAL"].includes(t.status),
        ).length;
      }
    }

    const activeWorks = works.filter((w) =>
      ["PLANNING", "READY", "RUNNING", "PAUSED"].includes(w.status),
    );
    const blockedWorks = works.filter((w) => w.status === "BLOCKED");
    const completedWorks = works.filter((w) => w.status === "COMPLETED").slice(0, 8);

    const alerts: Array<{ severity: "warning" | "error" | "info"; title: string; detail: string }> =
      [];
    if (pendingApprovals.length > 0) {
      alerts.push({
        severity: "warning",
        title: `${pendingApprovals.length} pending human approval(s)`,
        detail: "Review and approve or deny waiting operations in Activity & Approvals.",
      });
    }
    if (blockedWorks.length > 0) {
      alerts.push({
        severity: "error",
        title: `${blockedWorks.length} blocked work item(s)`,
        detail: "Blocked works require human reconciliation or approval before resuming.",
      });
    }
    const vaultStatus = runtime.credentialVault.getStatus();
    if (!vaultStatus.available) {
      alerts.push({
        severity: "info",
        title: "OS Credential Vault unavailable",
        detail: vaultStatus.reason ?? "No protected OS credential store detected.",
      });
    }

    const recentWorkEvents = works
      .slice(0, 10)
      .flatMap((w) => runtime.workEngine.getWorkHistory(w.id, 10))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 15);

    sendJson(res, 200, {
      counts: {
        projectsTotal: projects.length,
        projectsActive: activeProjects.length,
        worksTotal: works.length,
        worksActive: activeWorks.length,
        worksBlocked: blockedWorks.length,
        worksCompleted: worksByStatus.COMPLETED ?? 0,
        pendingTasks: pendingTasksCount,
        pendingApprovals: pendingApprovals.length,
        workOrdersTotal: workOrders.length,
        workOrdersActive: activeWorkOrders.length,
        workOrdersInReview: inReviewWorkOrders.length,
        providersConfigured: providers.length,
        providersAvailable: providers.filter((p) => p.lastHealth?.available).length,
      },
      worksByStatus,
      activeWorks: activeWorks.slice(0, 10),
      blockedWorks,
      recentCompletedWorks: completedWorks,
      recentWorkOrders: workOrders.slice(0, 8),
      pendingApprovals,
      providers,
      recentWorkEvents,
      recentAudit,
      alerts,
    });
    return true;
  }

  // --- Projects ---
  if (method === "GET" && pathname === "/api/projects") {
    const includeArchived = url.searchParams.get("includeArchived") === "true";
    const status = url.searchParams.get("status") as ProjectStatus | null;
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    let projects = runtime.projectRegistry.listProjects({
      includeArchived,
      status: status ?? undefined,
    });
    if (q) {
      projects = projects.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          p.rootPath.toLowerCase().includes(q),
      );
    }
    sendJson(res, 200, { projects });
    return true;
  }

  if (method === "POST" && pathname === "/api/projects") {
    const body = parseBody(RegisterProjectInputSchema, await readJsonBody(req));
    const project = runtime.projectRegistry.registerProject(body);
    sendJson(res, 201, { project });
    return true;
  }

  const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
  if (projectMatch) {
    const id = decodeURIComponent(projectMatch[1] ?? "");
    if (method === "GET") {
      const project = runtime.projectRegistry.getProjectOrThrow(id);
      const directoryCheck = runtime.projectRegistry.verifyProjectDirectory(id);
      const works = runtime.workEngine.listWorks({ projectId: id, limit: 50 });
      const memoriesCount = runtime.memoryStore.listByProject(id, { limit: 200 }).length;
      sendJson(res, 200, { project, directoryCheck, works, memoriesCount });
      return true;
    }
    if (method === "PATCH") {
      const body = parseBody(UpdateProjectInputSchema, await readJsonBody(req));
      const project = runtime.projectRegistry.updateProject(id, body);
      sendJson(res, 200, { project });
      return true;
    }
  }

  const projectActionMatch = /^\/api\/projects\/([^/]+)\/(archive|activate|deactivate)$/.exec(
    pathname,
  );
  if (method === "POST" && projectActionMatch) {
    const id = decodeURIComponent(projectActionMatch[1] ?? "");
    const action = projectActionMatch[2];
    const project =
      action === "archive"
        ? runtime.projectRegistry.archiveProject(id)
        : action === "activate"
          ? runtime.projectRegistry.activateProject(id)
          : runtime.projectRegistry.deactivateProject(id);
    sendJson(res, 200, { project });
    return true;
  }

  // --- Works ---
  if (method === "GET" && pathname === "/api/works") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const status = (url.searchParams.get("status") as WorkItemStatus | null) ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const works = runtime.workEngine.listWorks({
      projectId,
      status,
      limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 100,
    });
    sendJson(res, 200, { works });
    return true;
  }

  if (method === "POST" && pathname === "/api/works") {
    const body = parseBody(CreateWorkBodySchema, await readJsonBody(req));
    const created = runtime.workEngine.createWork({
      projectId: body.projectId,
      title: body.title,
      objective: body.objective,
      description: body.description,
      priority: body.priority,
      actor: "ui-operator",
    });
    if (body.autoPlan) {
      const planned = await runtime.workEngine.planWork(created.id, {
        constraints: body.constraints,
        actor: "ui-operator",
      });
      sendJson(res, 201, {
        work: planned.work,
        tasks: planned.tasks,
        snapshot: runtime.workEngine.getWorkStatus(planned.work.id),
      });
      return true;
    }
    sendJson(res, 201, {
      work: created,
      snapshot: runtime.workEngine.getWorkStatus(created.id),
    });
    return true;
  }

  const workIdMatch = /^\/api\/works\/([^/]+)$/.exec(pathname);
  if (method === "GET" && workIdMatch) {
    const id = decodeURIComponent(workIdMatch[1] ?? "");
    const scopedProjectId = url.searchParams.get("projectId") ?? undefined;
    const snapshot = runtime.workEngine.getWorkStatus(id);
    if (scopedProjectId && snapshot.work.projectId !== scopedProjectId) {
      throw new PolicyDeniedError(
        `Project isolation violation: WorkItem '${id}' belongs to project '${snapshot.work.projectId}', not '${scopedProjectId}'`,
      );
    }
    const approvals = runtime.approvalCenter.listApprovals({ workId: id });
    const workOrderId = runtime.workOrderOrchestrator.findWorkOrderIdForWorkItem(id);
    sendJson(res, 200, { snapshot, approvals, workOrderId });
    return true;
  }

  const workContextMatch = /^\/api\/works\/([^/]+)\/context$/.exec(pathname);
  if (method === "GET" && workContextMatch) {
    const workId = decodeURIComponent(workContextMatch[1] ?? "");
    const taskId = url.searchParams.get("taskId") ?? undefined;
    const maxCharsParam = url.searchParams.get("maxChars");
    const maxChars = maxCharsParam ? Number(maxCharsParam) : undefined;
    const snap = runtime.workEngine.getWorkStatus(workId);
    const bundle = runtime.contextBridge.buildContext({
      projectId: snap.work.projectId,
      workId,
      taskId,
      query: `${snap.work.title} ${snap.work.objective}`,
      maxChars: maxChars && Number.isInteger(maxChars) ? maxChars : undefined,
    });
    sendJson(res, 200, { contextBundle: bundle });
    return true;
  }

  const workActionMatch = /^\/api\/works\/([^/]+)\/(plan|run|pause|resume|cancel)$/.exec(pathname);
  if (method === "POST" && workActionMatch) {
    const workId = decodeURIComponent(workActionMatch[1] ?? "");
    const action = workActionMatch[2];
    const raw = await readJsonBody(req);

    if (action === "plan") {
      const body = parseBody(PlanWorkBodySchema, raw);
      const planned = await runtime.workEngine.planWork(workId, {
        strategyId: body.strategyId,
        constraints: body.constraints,
        actor: "ui-operator",
      });
      sendJson(res, 200, {
        work: planned.work,
        tasks: planned.tasks,
        snapshot: runtime.workEngine.getWorkStatus(workId),
      });
      return true;
    }

    if (action === "run") {
      const body = parseBody(RunOrResumeWorkBodySchema, raw);
      const snapshot = await runtime.workEngine.runWork(workId, {
        actor: "ui-operator",
        maxTasks: body.maxTasks,
        providerId: body.providerId,
        model: body.model,
        // Web UI uses deferred Approval Center instead of blocking TTY readline
        interactiveApproval: body.interactiveApproval ?? false,
      });
      sendJson(res, 200, { snapshot });
      return true;
    }

    if (action === "resume") {
      const body = parseBody(RunOrResumeWorkBodySchema, raw);
      const result = await runtime.workEngine.resumeWork(workId, {
        actor: "ui-operator",
        maxTasks: body.maxTasks,
        providerId: body.providerId,
        model: body.model,
        retryFailedTasks: body.retryFailedTasks,
        interactiveApproval: body.interactiveApproval ?? false,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (action === "pause") {
      const body = parseBody(ReasonBodySchema, raw);
      const work = runtime.workEngine.pauseWork(
        workId,
        auth.actorId,
        body.reason ?? "Paused from Workspace UI",
      );
      recordApiMutationAudit(runtime, auth, {
        operation: "api.work.pause",
        category: "system",
        input: { workId, reason: body.reason ?? null },
      });
      sendJson(res, 200, { work, snapshot: runtime.workEngine.getWorkStatus(workId) });
      return true;
    }

    if (action === "cancel") {
      const body = parseBody(ReasonBodySchema, raw);
      const work = runtime.workEngine.cancelWork(
        workId,
        auth.actorId,
        body.reason ?? "Cancelled from Workspace UI",
      );
      recordApiMutationAudit(runtime, auth, {
        operation: "api.work.cancel",
        category: "system",
        input: { workId, reason: body.reason ?? null },
      });
      sendJson(res, 200, { work, snapshot: runtime.workEngine.getWorkStatus(workId) });
      return true;
    }
  }

  const taskActionMatch = /^\/api\/works\/([^/]+)\/tasks\/([^/]+)\/(approve|deny|reconcile)$/.exec(
    pathname,
  );
  if (method === "POST" && taskActionMatch) {
    const workId = decodeURIComponent(taskActionMatch[1] ?? "");
    const taskId = decodeURIComponent(taskActionMatch[2] ?? "");
    const action = taskActionMatch[3];
    const raw = await readJsonBody(req);

    if (action === "approve" || action === "deny") {
      const body = parseBody(ReasonBodySchema, raw);
      if (body.actor && body.actor !== auth.actorId) {
        throw new ApprovalDeniedError(
          `Identity spoofing denied: client-supplied actor '${body.actor}' cannot override server-bound principal '${auth.actorId}'`,
        );
      }
      const pending = runtime.approvalCenter
        .listApprovals({ workId, status: "PENDING" })
        .find((a) => a.taskId === taskId);
      if (!pending) {
        throw new ApprovalDeniedError(
          `No pending ApprovalCenter request found for task '${taskId}' in work '${workId}'; direct WorkEngine bypass is forbidden`,
        );
      }
      const decision = action === "approve" ? "APPROVED" : "DENIED";
      const approval = runtime.approvalCenter.decide({
        approvalId: pending.id,
        decision,
        decidedBy: auth.actorId,
        note: body.reason ?? `${decision} via Workspace UI`,
      });
      recordApiMutationAudit(runtime, auth, {
        operation: `api.work.task.${action}`,
        category: "system",
        input: { workId, taskId, approvalId: approval.id, decision },
        requiresHumanHighRisk: true,
      });
      const snapshot = runtime.workEngine.getWorkStatus(workId);
      const task = snapshot.tasks.find((t) => t.id === taskId) ?? null;
      sendJson(res, 200, { task, approval, snapshot });
      return true;
    }
    if (action === "reconcile") {
      const body = parseBody(ReconcileBodySchema, raw);
      const task = runtime.workEngine.reconcileTask(
        workId,
        taskId,
        body.decision,
        auth.actorId,
        body.note ?? "",
      );
      recordApiMutationAudit(runtime, auth, {
        operation: "api.work.task.reconcile",
        category: "system",
        input: { workId, taskId, decision: body.decision },
      });
      sendJson(res, 200, { task, snapshot: runtime.workEngine.getWorkStatus(workId) });
      return true;
    }
  }

  // --- Memories ---
  if (method === "GET" && pathname === "/api/memories") {
    const projectId = url.searchParams.get("projectId");
    if (!projectId) {
      throw new ValidationError("projectId query parameter is required for /api/memories");
    }
    const category = (url.searchParams.get("category") as MemoryCategory | null) ?? undefined;
    const origin = (url.searchParams.get("origin") as MemoryOrigin | null) ?? undefined;
    const searchText = url.searchParams.get("q") ?? undefined;
    const includeInvalidated = url.searchParams.get("includeInvalidated") === "true";
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const memories = runtime.memoryStore.listByProject(projectId, {
      category,
      origin,
      searchText,
      includeInvalidated,
      limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 300) : 100,
    });
    sendJson(res, 200, { memories });
    return true;
  }

  if (method === "GET" && pathname === "/api/memories/export") {
    const projectId = url.searchParams.get("projectId");
    if (!projectId) {
      throw new ValidationError("projectId query parameter is required");
    }
    const format = url.searchParams.get("format") ?? "markdown";
    if (format === "json") {
      const json = runtime.memoryStore.exportJsonSummary(projectId, {
        includeInvalidated: url.searchParams.get("includeInvalidated") === "true",
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(json);
      return true;
    }
    const md = runtime.memoryStore.exportMarkdownSummary(projectId);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.end(md);
    return true;
  }

  if (method === "POST" && pathname === "/api/memories") {
    const body = parseBody(CreateMemoryInputSchema, await readJsonBody(req));
    runtime.projectRegistry.getProjectOrThrow(body.projectId);
    const memory = runtime.memoryStore.record(body);
    sendJson(res, 201, { memory });
    return true;
  }

  const memoryPatchMatch = /^\/api\/memories\/([^/]+)$/.exec(pathname);
  if (method === "PATCH" && memoryPatchMatch) {
    const memoryId = decodeURIComponent(memoryPatchMatch[1] ?? "");
    const raw = (await readJsonBody(req)) as Record<string, unknown>;
    const projectId = typeof raw.projectId === "string" ? raw.projectId : "";
    if (!projectId) {
      throw new ValidationError("projectId is required in memory update body");
    }
    const { projectId: _omit, ...patchRaw } = raw;
    const patch = parseBody(UpdateMemoryInputSchema, patchRaw);
    const memory = runtime.memoryStore.update(projectId, memoryId, patch);
    sendJson(res, 200, { memory });
    return true;
  }

  const memoryInvMatch = /^\/api\/memories\/([^/]+)\/invalidate$/.exec(pathname);
  if (method === "POST" && memoryInvMatch) {
    const memoryId = decodeURIComponent(memoryInvMatch[1] ?? "");
    const body = parseBody(InvalidateMemoryBodySchema, await readJsonBody(req));
    const memory = runtime.memoryStore.invalidate(body.projectId, memoryId, body.reason);
    sendJson(res, 200, { memory });
    return true;
  }

  // --- Approval Center ---
  if (method === "GET" && pathname === "/api/approvals") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const workId = url.searchParams.get("workId") ?? undefined;
    const status = url.searchParams.get("status") as "PENDING" | "APPROVED" | "DENIED" | null;
    const approvals = runtime.approvalCenter.listApprovals({
      projectId,
      workId,
      status: status ?? undefined,
    });
    sendJson(res, 200, { approvals });
    return true;
  }

  const approvalDecideMatch = /^\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
  if (method === "POST" && approvalDecideMatch) {
    const approvalId = decodeURIComponent(approvalDecideMatch[1] ?? "");
    const body = parseBody(DecideApprovalBodySchema, await readJsonBody(req));
    if (body.decidedBy && body.decidedBy !== auth.actorId) {
      throw new ApprovalDeniedError(
        `Identity spoofing denied: client-supplied decidedBy '${body.decidedBy}' cannot override server-bound principal '${auth.actorId}'`,
      );
    }
    const approval = runtime.approvalCenter.decide({
      approvalId,
      decision: body.decision,
      decidedBy: auth.actorId,
      note: body.note,
    });
    recordApiMutationAudit(runtime, auth, {
      operation: "api.approval.decide",
      category: "system",
      input: { approvalId, decision: body.decision },
      requiresHumanHighRisk: auth.actorKind === "HUMAN",
    });
    sendJson(res, 200, { approval });
    return true;
  }

  // --- Activity & Audit Feed ---
  if (method === "GET" && pathname === "/api/activity") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const workId = url.searchParams.get("workId") ?? undefined;
    const typeFilter = url.searchParams.get("type") ?? undefined;
    const since = url.searchParams.get("since") ?? undefined;
    const until = url.searchParams.get("until") ?? undefined;
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "80") || 80));

    const works = workId
      ? [runtime.workEngine.getWorkStatus(workId).work]
      : runtime.workEngine.listWorks({ projectId, limit: 50 });

    const workEvents = works.flatMap((w) =>
      runtime.workEngine.getWorkHistory(w.id, 50).map((ev) => ({
        id: ev.id,
        source: "work" as const,
        timestamp: ev.createdAt,
        projectId: ev.projectId,
        workId: ev.workId,
        taskId: ev.taskId,
        type: ev.eventType,
        actor: ev.actor,
        summary: redactText(
          `${ev.eventType}${ev.taskId ? ` (task ${ev.taskId.slice(0, 8)})` : ""}`,
        ),
        details: ev.payload,
      })),
    );

    const auditEvents =
      !projectId && !workId
        ? runtime.queryAudit({ limit: 80 }).map((ev) => ({
            id: ev.id,
            source: "audit" as const,
            timestamp: ev.timestampUtc,
            projectId: null,
            workId: null,
            taskId: ev.taskId,
            type: `AUDIT:${ev.operation}:${ev.status}`,
            actor: ev.actor,
            summary: redactText(
              `${ev.operation} -> ${ev.status} (${ev.policyDecision})${ev.errorSummary ? ` — ${ev.errorSummary}` : ""}`,
            ),
            details: {
              category: ev.category,
              policyDecision: ev.policyDecision,
              approvalStatus: ev.approvalStatus,
              exitCode: ev.exitCode,
              durationMs: ev.durationMs,
            },
          }))
        : [];

    let combined = [...workEvents, ...auditEvents];
    if (typeFilter) {
      const lower = typeFilter.toLowerCase();
      combined = combined.filter((item) => item.type.toLowerCase().includes(lower));
    }
    if (since) {
      combined = combined.filter((item) => item.timestamp >= since);
    }
    if (until) {
      combined = combined.filter((item) => item.timestamp <= until);
    }
    combined.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    sendJson(res, 200, { events: combined.slice(0, limit) });
    return true;
  }

  // --- Providers ---
  if (method === "GET" && pathname === "/api/providers") {
    sendJson(res, 200, { providers: runtime.providerManager.listProviders() });
    return true;
  }

  if (method === "POST" && pathname === "/api/providers") {
    const body = parseBody(SaveProviderConfigSchema, await readJsonBody(req));
    const isCloudOrRemote =
      body.type === "gemini" ||
      body.type === "openai" ||
      body.type === "anthropic" ||
      body.type === "meta" ||
      body.allowRemote === true ||
      Boolean(body.credentialRef);
    const spec = {
      operation: "api.provider.save",
      category: "system" as const,
      input: { id: body.id, type: body.type, enabled: body.enabled ?? true },
      requiresHumanHighRisk: isCloudOrRemote,
    };
    authorizeApiMutation(runtime, auth, spec);
    const provider = runtime.providerManager.saveProvider(body);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 201, { provider });
    return true;
  }

  const providerIdMatch = /^\/api\/providers\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && providerIdMatch) {
    const id = decodeURIComponent(providerIdMatch[1] ?? "");
    const spec = {
      operation: "api.provider.delete",
      category: "system" as const,
      input: { id },
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const deleted = runtime.providerManager.removeProvider(id);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { deleted });
    return true;
  }

  const providerActionMatch = /^\/api\/providers\/([^/]+)\/(test|models|default)$/.exec(pathname);
  if (providerActionMatch) {
    const id = decodeURIComponent(providerActionMatch[1] ?? "");
    const action = providerActionMatch[2];
    if (method === "POST" && action === "test") {
      const health = await runtime.providerManager.testProvider(id);
      sendJson(res, 200, { health });
      return true;
    }
    if (method === "GET" && action === "models") {
      const models = await runtime.providerManager.listModels(id);
      sendJson(res, 200, { models });
      return true;
    }
    if (method === "POST" && action === "default") {
      const body = parseBody(SetDefaultProviderBodySchema, await readJsonBody(req));
      const targetProvider = runtime.providerManager.getProviderConfig(id);
      const isCloudOrRemoteTarget =
        id === "gemini" ||
        id === "openai" ||
        id === "anthropic" ||
        id === "meta" ||
        targetProvider?.type === "gemini" ||
        targetProvider?.type === "openai" ||
        targetProvider?.type === "anthropic" ||
        targetProvider?.type === "meta" ||
        Boolean(targetProvider?.credentialRef) ||
        targetProvider?.metadata?.allowRemote === true;
      const spec = {
        operation: "api.provider.set_default",
        category: "system" as const,
        input: { id, defaultModel: body.defaultModel ?? null },
        requiresHumanHighRisk: isCloudOrRemoteTarget,
      };
      authorizeApiMutation(runtime, auth, spec);
      const provider = runtime.providerManager.setDefaultProvider(id, body.defaultModel);
      recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
      sendJson(res, 200, { provider });
      return true;
    }
  }

  // --- Credential Vault (NEVER returns secrets) ---
  if (method === "GET" && pathname === "/api/vault/status") {
    sendJson(res, 200, { status: runtime.credentialVault.getStatus() });
    return true;
  }

  if (method === "GET" && pathname === "/api/vault/credentials") {
    sendJson(res, 200, {
      status: runtime.credentialVault.getStatus(),
      credentials: runtime.credentialVault.listCredentials(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/vault/credentials") {
    const body = parseBody(SaveCredentialBodySchema, await readJsonBody(req));
    const spec = {
      operation: "api.vault.set_credential",
      category: "system" as const,
      input: { key: body.key, providerId: body.providerId ?? null, label: body.label ?? null },
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    if (isReservedInternalCredentialKey(body.key)) {
      recordApiMutationAudit(
        runtime,
        auth,
        spec,
        "DENIED",
        `Reserved internal cryptographic credential key '${body.key}' cannot be modified via generic vault API`,
      );
      throw new PolicyDeniedError(
        `Reserved internal cryptographic credential key '${body.key}' cannot be mutated via generic vault API`,
      );
    }
    const credential = runtime.credentialVault.setCredential(body);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 201, { credential });
    return true;
  }

  const vaultDeleteMatch = /^\/api\/vault\/credentials\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && vaultDeleteMatch) {
    const key = decodeURIComponent(vaultDeleteMatch[1] ?? "");
    const spec = {
      operation: "api.vault.delete_credential",
      category: "system" as const,
      input: { key },
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    if (isReservedInternalCredentialKey(key)) {
      recordApiMutationAudit(
        runtime,
        auth,
        spec,
        "DENIED",
        `Reserved internal cryptographic credential key '${key}' cannot be deleted via generic vault API`,
      );
      throw new PolicyDeniedError(
        `Reserved internal cryptographic credential key '${key}' cannot be deleted via generic vault API`,
      );
    }
    const deleted = runtime.credentialVault.deleteCredential(key);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { deleted });
    return true;
  }

  // --- Command Analyzer ---
  if (method === "POST" && pathname === "/api/commands/analyze") {
    const body = parseBody(NaturalCommandInputSchema, await readJsonBody(req));
    const analysis = await runtime.commandAnalyzer.analyze(body);
    sendJson(res, 200, { analysis });
    return true;
  }

  if (method === "POST" && pathname === "/api/commands/commit") {
    const body = parseBody(CommitCommandProposalSchema, await readJsonBody(req));
    const result = await runtime.commandAnalyzer.commitProposal(body.analysisId, {
      approved: body.approved,
      actor: auth.actorId,
      title: body.title,
    });
    recordApiMutationAudit(runtime, auth, {
      operation: "api.commands.commit",
      category: "system",
      input: { analysisId: body.analysisId, workId: result.work.id, approved: body.approved },
    });
    sendJson(res, 201, {
      work: result.work,
      tasks: result.tasks,
      snapshot: runtime.workEngine.getWorkStatus(result.work.id),
    });
    return true;
  }

  // --- Settings & Diagnostics (strictly redacted, zero secrets) ---
  if (method === "GET" && pathname === "/api/settings") {
    const status = await runtime.getSystemStatus();
    sendJson(res, 200, {
      status,
      vault: runtime.credentialVault.getStatus(),
      config: {
        workspaceDir: runtime.config.workspaceDir,
        security: runtime.config.security,
        shell: runtime.config.shell,
        agent: runtime.config.agent,
        logging: runtime.config.logging,
      },
      sseClients: sseBroker.clientCount(),
    });
    return true;
  }

  // --- Stage 4 Autonomous Operations & Knowledge Intelligence routes ---
  if (await handleStage4ApiRoute(req, res, url, runtime, auth)) {
    return true;
  }

  // --- Stage 5 Local AI, Audiovisual, Semantic, Computer Use, Startup & Diagnostics routes ---
  if (await handleStage5ApiRoute(req, res, url, runtime, auth)) {
    return true;
  }

  // --- Stage 6 / 6.4 WorkOrders, Lifecycle Orchestration, Actors & Event Replay routes ---
  if (await handleStage6ApiRoute(req, res, url, runtime, sseBroker, auth)) {
    return true;
  }

  // --- Stage 7 AI Intelligence, Provider Health, Model Catalog & Multi-Agent Orchestration routes ---
  if (await handleStage7ApiRoute(req, res, url, runtime, auth)) {
    return true;
  }

  throw new LocalApiError(`Unknown API endpoint: ${method} ${pathname}`, 404);
}
