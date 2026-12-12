import type http from "node:http";
import { z } from "zod";
import { PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type {
  AgentRole,
  BenchmarkCategory,
  ModelTaskProfile,
  OrchestrationRunStatus,
  ProviderLocalityClass,
  RoutingMode,
  TaskComplexityLevel,
} from "../../kernel/index.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import { StartOrchestrationInputSchema } from "../multi-agent/index.js";
import {
  authorizeApiMutation,
  type LocalApiAuthContext,
  readJsonBody,
  recordApiMutationAudit,
  sendJson,
} from "./security.js";

const VALID_ORCHESTRATION_STATUSES = new Set<string>([
  "PLANNING",
  "RUNNING",
  "WAITING_APPROVAL",
  "IN_REVIEW",
  "COMPLETED",
  "PARTIAL",
  "FAILED",
  "CANCELLED",
]);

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

const ValidateProvidersBodySchema = z
  .object({
    providerIds: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
    optInLivePaid: z.boolean().optional().default(false),
    optInLiveLocal: z.boolean().optional().default(false),
    maxCostUsd: z.number().positive().max(5).optional(),
    maxTokens: z.number().int().min(200).max(20_000).optional(),
    maxRequests: z.number().int().min(1).max(20).optional(),
    maxConcurrency: z.number().int().min(1).max(2).optional(),
    modelOverrides: z.record(z.string(), z.string().trim().min(1).max(120)).optional(),
  })
  .strict();

const BenchmarkCategorySchema = z.enum([
  "REASONING",
  "CODING",
  "AGENTIC",
  "KNOWLEDGE",
  "SECURITY",
  "STRUCTURED_OUTPUT",
]);

const RecommendModelBodySchema = z
  .object({
    category: BenchmarkCategorySchema,
    benchmarkVersion: z.string().trim().min(1).max(80).optional(),
    localOnly: z.boolean().optional(),
    preferLowLatency: z.boolean().optional(),
    preferLowCost: z.boolean().optional(),
  })
  .strict();

const SelectAgentBodySchema = z
  .object({
    requiredRole: z.enum([
      "ARCHITECT",
      "DEVELOPER",
      "RESEARCHER",
      "ANALYST",
      "REVIEWER",
      "COORDINATOR",
    ]),
    requiredCapabilities: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    requiredScopes: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    benchmarkCategory: BenchmarkCategorySchema.optional(),
    preferLowLatency: z.boolean().optional(),
    preferLowCost: z.boolean().optional(),
    requireKnowledgeContext: z.boolean().optional(),
    requireProjectMemories: z.boolean().optional(),
    excludeAgentIds: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  })
  .strict();

function decodePathParam(raw: string, name: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ValidationError(`Invalid URL encoding for parameter '${name}'`);
  }
}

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
    const decision = runtime.modelRouter.route(
      {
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
      },
      { emitEvent: false },
    );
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
    const rawStatus = url.searchParams.get("status");
    if (rawStatus !== null && !VALID_ORCHESTRATION_STATUSES.has(rawStatus)) {
      throw new ValidationError(`Invalid orchestration status filter '${rawStatus}'`);
    }
    const status = (rawStatus ?? undefined) as OrchestrationRunStatus | undefined;
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Math.max(1, Math.min(200, Number(limitParam) || 50)) : undefined;
    sendJson(res, 200, {
      runs: runtime.multiAgentOrchestrator.listRuns({ projectId, workOrderId, status, limit }),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/ai/orchestrations") {
    const raw = await readJsonBody(req);
    const parsed = StartOrchestrationInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("Invalid orchestration request", {
        details: { issues: parsed.error.issues },
      });
    }
    const data = parsed.data;
    const requiresHumanHighRisk =
      data.autonomyLevel === "AUTONOMOUS" ||
      Boolean(data.customNodes?.some((n) => n.hasSideEffects));

    const policySpec = {
      operation: "api.ai.orchestrations.start",
      category: "system" as const,
      requiresHumanHighRisk,
      input: {
        projectId: data.projectId,
        strategy: data.strategy ?? "AUTO",
        autonomyLevel: data.autonomyLevel,
      },
    };
    authorizeApiMutation(runtime, auth, policySpec);
    const run = await runtime.multiAgentOrchestrator.startAndRun(data, {
      initiatedBy: auth.actorId,
    });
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
    const runId = decodePathParam(runMatch[1] as string, "runId");
    const subAction = runMatch[2];
    const requestedProjectId = url.searchParams.get("projectId") ?? undefined;

    if (method === "GET" && !subAction) {
      const run = runtime.multiAgentOrchestrator.getRun(runId);
      if (!run) {
        sendJson(res, 404, {
          error: { code: "NOT_FOUND", message: `Orchestration run '${runId}' not found` },
        });
        return true;
      }
      if (requestedProjectId && run.projectId !== requestedProjectId) {
        throw new PolicyDeniedError(
          `Orchestration run '${runId}' does not belong to project '${requestedProjectId}'`,
        );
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
      const existing = runtime.multiAgentOrchestrator.getRun(runId);
      if (existing && requestedProjectId && existing.projectId !== requestedProjectId) {
        throw new PolicyDeniedError(
          `Orchestration run '${runId}' does not belong to project '${requestedProjectId}'`,
        );
      }
      const policySpec = {
        operation: "api.ai.orchestrations.cancel",
        category: "system" as const,
        input: { runId, reason: parsed.data.reason ?? null },
      };
      authorizeApiMutation(runtime, auth, policySpec);
      const run = runtime.multiAgentOrchestrator.cancelRun(runId, parsed.data.reason, auth.actorId);
      recordApiMutationAudit(runtime, auth, policySpec);
      sendJson(res, 200, { run });
      return true;
    }

    if (method === "POST" && subAction === "recover") {
      const existing = runtime.multiAgentOrchestrator.getRun(runId);
      if (existing && requestedProjectId && existing.projectId !== requestedProjectId) {
        throw new PolicyDeniedError(
          `Orchestration run '${runId}' does not belong to project '${requestedProjectId}'`,
        );
      }
      const policySpec = {
        operation: "api.ai.orchestrations.recover",
        category: "system" as const,
        input: { runId },
      };
      authorizeApiMutation(runtime, auth, policySpec);
      const run = await runtime.multiAgentOrchestrator.recoverRun(runId, {
        initiatedBy: auth.actorId,
      });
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

  // --- Stage 7.3: Provider Compatibility Matrix, Validation & Model Intelligence ---
  if (method === "GET" && pathname === "/api/ai/compatibility") {
    const providerId = url.searchParams.get("providerId") ?? undefined;
    const localityRaw = url.searchParams.get("locality") ?? undefined;
    const locality =
      localityRaw === "LOCAL" || localityRaw === "CLOUD" || localityRaw === "UNKNOWN"
        ? (localityRaw as ProviderLocalityClass)
        : undefined;
    sendJson(res, 200, {
      allowPaidProviders: runtime.resourceManager.getLimits().allowPaidProviders,
      records: runtime.providerValidation.listCompatibilityMatrix({ providerId, locality }),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/ai/providers/validate") {
    const raw = await readJsonBody(req);
    const parsed = ValidateProvidersBodySchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new ValidationError("Invalid provider validation request", {
        details: { issues: parsed.error.issues },
      });
    }
    const policySpec = {
      operation: "api.ai.providers.validate",
      category: "system" as const,
      input: {
        providerIds: parsed.data.providerIds ?? "all",
        optInLivePaid: parsed.data.optInLivePaid,
        optInLiveLocal: parsed.data.optInLiveLocal,
        maxCostUsd: parsed.data.maxCostUsd ?? null,
      },
      requiresHumanHighRisk: parsed.data.optInLivePaid === true,
    };
    authorizeApiMutation(runtime, auth, policySpec);
    const report = await runtime.providerValidation.validateProviders({
      ...parsed.data,
      actorId: auth.actorId,
    });
    recordApiMutationAudit(runtime, auth, {
      ...policySpec,
      input: {
        runId: report.runId,
        totalRequestsExecuted: report.totalRequestsExecuted,
        totalTokensUsed: report.totalTokensUsed,
        totalKnownCostUsd: report.totalKnownCostUsd,
      },
    });
    sendJson(res, 200, { report });
    return true;
  }

  if (method === "GET" && pathname === "/api/ai/intelligence/profiles") {
    const providerId = url.searchParams.get("providerId") ?? undefined;
    const modelId = url.searchParams.get("modelId") ?? undefined;
    const benchmarkVersion = url.searchParams.get("benchmarkVersion") ?? undefined;
    sendJson(res, 200, {
      profiles: runtime.modelIntelligence.listPerformanceProfiles({
        providerId,
        modelId,
        benchmarkVersion,
      }),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/ai/intelligence/insights") {
    const providerId = url.searchParams.get("providerId") ?? undefined;
    const modelId = url.searchParams.get("modelId") ?? undefined;
    const refresh = url.searchParams.get("refresh") === "true";
    const insights = refresh
      ? runtime.modelIntelligence.analyzeInsights({ providerId, modelId, persist: true })
      : runtime.modelIntelligence.listInsights({ providerId, modelId });
    sendJson(res, 200, { insights });
    return true;
  }

  if (method === "POST" && pathname === "/api/ai/intelligence/recommend") {
    const raw = await readJsonBody(req);
    const parsed = RecommendModelBodySchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("Invalid model recommendation request", {
        details: { issues: parsed.error.issues },
      });
    }
    const recommendation = runtime.modelRouter.recommendForCategory(
      parsed.data.category as BenchmarkCategory,
      {
        benchmarkVersion: parsed.data.benchmarkVersion,
        localOnly: parsed.data.localOnly,
        preferLowLatency: parsed.data.preferLowLatency,
        preferLowCost: parsed.data.preferLowCost,
      },
    );
    sendJson(res, 200, { recommendation });
    return true;
  }

  if (method === "POST" && pathname === "/api/ai/agents/select") {
    const raw = await readJsonBody(req);
    const parsed = SelectAgentBodySchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("Invalid agent selection request", {
        details: { issues: parsed.error.issues },
      });
    }
    const assignment = runtime.intelligentAgentSelector.selectAgent({
      requiredRole: parsed.data.requiredRole as AgentRole,
      requiredCapabilities: parsed.data.requiredCapabilities,
      requiredScopes: parsed.data.requiredScopes,
      benchmarkCategory: parsed.data.benchmarkCategory as BenchmarkCategory | undefined,
      preferLowLatency: parsed.data.preferLowLatency,
      preferLowCost: parsed.data.preferLowCost,
      requireKnowledgeContext: parsed.data.requireKnowledgeContext,
      requireProjectMemories: parsed.data.requireProjectMemories,
      excludeAgentIds: parsed.data.excludeAgentIds,
    });
    sendJson(res, 200, { assignment });
    return true;
  }

  return false;
}
