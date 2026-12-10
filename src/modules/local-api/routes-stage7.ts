import type http from "node:http";
import { z } from "zod";
import { ValidationError } from "../../kernel/errors.js";
import type {
  ModelTaskProfile,
  OrchestrationRunStatus,
  RoutingMode,
  TaskComplexityLevel,
} from "../../kernel/index.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import {
  authorizeApiMutation,
  type LocalApiAuthContext,
  readJsonBody,
  recordApiMutationAudit,
  sendJson,
} from "./security.js";

const RoutePreviewBodySchema = z
  .object({
    profile: z.enum([
      "CLASSIFICATION",
      "STRUCTURED_EXTRACTION",
      "SUMMARIZATION",
      "COMPLEX_PLANNING",
      "CODE_ANALYSIS",
      "EXERCISE_GENERATION",
      "DEEP_RESEARCH",
      "EMBEDDINGS",
    ]),
    mode: z
      .enum([
        "AUTO",
        "PREFERRED_PROVIDER",
        "PREFERRED_MODEL",
        "LOCAL_FIRST",
        "COST_OPTIMIZED",
        "QUALITY_OPTIMIZED",
        "LOW_LATENCY",
        "PRIVACY_FIRST",
        "MANUAL",
      ])
      .optional()
      .default("AUTO"),
    complexity: z.enum(["LOW", "MEDIUM", "HIGH"]).optional(),
    preferredProviderId: z.string().trim().min(1).max(64).optional(),
    preferredModelId: z.string().trim().min(1).max(120).optional(),
    manualProviderId: z.string().trim().min(1).max(64).optional(),
    manualModelId: z.string().trim().min(1).max(120).optional(),
    requireToolCalling: z.boolean().optional(),
    requireStreaming: z.boolean().optional(),
    requireStructuredOutput: z.boolean().optional(),
    requireVision: z.boolean().optional(),
    privacyRequired: z.boolean().optional(),
    minContextTokens: z.number().int().min(1).optional(),
    maxLatencyMs: z.number().int().min(1).optional(),
    maxEstimatedCostUsd: z.number().min(0).optional(),
    estimatedInputTokens: z.number().int().min(0).optional(),
  })
  .strict();

const CancelOrchestrationBodySchema = z
  .object({
    reason: z.string().max(400).optional(),
  })
  .strict();

export async function handleStage7ApiRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  runtime: SynapseRuntime,
  auth: LocalApiAuthContext,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // --- Provider Health & Registry ---
  if (method === "GET" && pathname === "/api/ai/providers/health") {
    sendJson(res, 200, {
      allowPaidProviders: runtime.resourceManager.getLimits().allowPaidProviders,
      providers: runtime.providerRegistry.listHealthSnapshots(),
    });
    return true;
  }

  // --- Model Catalog & Routing Decision Preview ---
  if (method === "GET" && pathname === "/api/ai/models") {
    const providerId = url.searchParams.get("providerId") ?? undefined;
    const enabledOnly = url.searchParams.get("enabledOnly") === "true";
    sendJson(res, 200, {
      models: runtime.modelCatalog.listModels({ providerId, enabledOnly }),
      health: runtime.modelCatalog.health.listAll(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/ai/models/route") {
    const raw = await readJsonBody(req);
    const parsed = RoutePreviewBodySchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("Invalid model route preview request", {
        details: { issues: parsed.error.issues },
      });
    }
    const decision = runtime.modelRouter.route({
      profile: parsed.data.profile as ModelTaskProfile,
      mode: parsed.data.mode as RoutingMode,
      complexity: parsed.data.complexity as TaskComplexityLevel | undefined,
      preferredProviderId: parsed.data.preferredProviderId,
      preferredModelId: parsed.data.preferredModelId,
      manualProviderId: parsed.data.manualProviderId,
      manualModelId: parsed.data.manualModelId,
      requireToolCalling: parsed.data.requireToolCalling,
      requireStreaming: parsed.data.requireStreaming,
      requireStructuredOutput: parsed.data.requireStructuredOutput,
      requireVision: parsed.data.requireVision,
      privacyRequired: parsed.data.privacyRequired,
      minContextTokens: parsed.data.minContextTokens,
      maxLatencyMs: parsed.data.maxLatencyMs,
      maxEstimatedCostUsd: parsed.data.maxEstimatedCostUsd,
      estimatedInputTokens: parsed.data.estimatedInputTokens,
    });
    sendJson(res, 200, { decision });
    return true;
  }

  // --- AI Resource & Cost Accounting ---
  if (method === "GET" && pathname === "/api/ai/usage") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const workOrderId = url.searchParams.get("workOrderId") ?? undefined;
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Math.max(1, Math.min(200, Number(limitParam) || 50)) : 50;
    sendJson(res, 200, {
      summary: runtime.aiResourceAccounting.summarizeUsage({ projectId, workOrderId }),
      recent: runtime.aiResourceAccounting.listAccounting({ projectId, workOrderId, limit }),
      activeConcurrentCalls: runtime.aiResourceAccounting.getActiveConcurrentCalls(),
    });
    return true;
  }

  // --- Agent Registry ---
  if (method === "GET" && pathname === "/api/ai/agents") {
    sendJson(res, 200, {
      agents: runtime.agentRegistry.listAgents(),
    });
    return true;
  }

  // --- Multi-Agent Orchestration ---
  if (method === "GET" && pathname === "/api/ai/orchestrations") {
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const workOrderId = url.searchParams.get("workOrderId") ?? undefined;
    const status = (url.searchParams.get("status") ?? undefined) as
      | OrchestrationRunStatus
      | undefined;
    sendJson(res, 200, {
      runs: runtime.multiAgentOrchestrator.listRuns({ projectId, workOrderId, status }),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/ai/orchestrations") {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const policySpec = {
      operation: "api.ai.orchestrations.start",
      category: "system" as const,
      input: {
        projectId: typeof body.projectId === "string" ? body.projectId : null,
        strategy: typeof body.strategy === "string" ? body.strategy : "AUTO",
      },
    };
    authorizeApiMutation(runtime, auth, policySpec);
    const run = await runtime.multiAgentOrchestrator.startAndRun(
      body as Parameters<typeof runtime.multiAgentOrchestrator.startAndRun>[0],
    );
    recordApiMutationAudit(runtime, auth, {
      ...policySpec,
      input: {
        runId: run.id,
        projectId: run.projectId,
        workOrderId: run.workOrderId,
        strategy: run.strategy,
        routingMode: run.routingMode,
      },
    });
    sendJson(res, 201, {
      run,
      checkpoints: runtime.multiAgentOrchestrator.listCheckpoints(run.id),
    });
    return true;
  }

  const runMatch = /^\/api\/ai\/orchestrations\/([^/]+)(?:\/(cancel|recover))?$/.exec(pathname);
  if (runMatch) {
    const runId = decodeURIComponent(runMatch[1] as string);
    const subAction = runMatch[2];

    if (method === "GET" && !subAction) {
      const run = runtime.multiAgentOrchestrator.getRun(runId);
      if (!run) {
        sendJson(res, 404, {
          error: { code: "NOT_FOUND", message: `Orchestration run '${runId}' not found` },
        });
        return true;
      }
      sendJson(res, 200, {
        run,
        checkpoints: runtime.multiAgentOrchestrator.listCheckpoints(run.id),
      });
      return true;
    }

    if (method === "POST" && subAction === "cancel") {
      const raw = await readJsonBody(req);
      const parsed = CancelOrchestrationBodySchema.safeParse(raw ?? {});
      if (!parsed.success) {
        throw new ValidationError("Invalid cancellation body", {
          details: { issues: parsed.error.issues },
        });
      }
      const policySpec = {
        operation: "api.ai.orchestrations.cancel",
        category: "system" as const,
        input: { runId, reason: parsed.data.reason ?? null },
      };
      authorizeApiMutation(runtime, auth, policySpec);
      const run = runtime.multiAgentOrchestrator.cancelRun(runId, parsed.data.reason);
      recordApiMutationAudit(runtime, auth, policySpec);
      sendJson(res, 200, { run });
      return true;
    }

    if (method === "POST" && subAction === "recover") {
      const policySpec = {
        operation: "api.ai.orchestrations.recover",
        category: "system" as const,
        input: { runId },
      };
      authorizeApiMutation(runtime, auth, policySpec);
      const run = await runtime.multiAgentOrchestrator.recoverRun(runId);
      recordApiMutationAudit(runtime, auth, {
        ...policySpec,
        input: { runId: run.id, status: run.status },
      });
      sendJson(res, 200, {
        run,
        checkpoints: runtime.multiAgentOrchestrator.listCheckpoints(run.id),
      });
      return true;
    }
  }

  return false;
}
