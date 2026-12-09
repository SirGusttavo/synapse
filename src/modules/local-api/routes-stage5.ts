import type http from "node:http";
import { z } from "zod";
import { ValidationError } from "../../kernel/errors.js";
import type { ModelTaskProfile } from "../../kernel/stage5-types.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import { ALL_MODEL_TASK_PROFILES } from "../agent-gateway/index.js";
import { CreateLongTermGoalSchema } from "../system-diagnostics/index.js";
import {
  authorizeApiMutation,
  type LocalApiAuthContext,
  readJsonBody,
  recordApiMutationAudit,
  sendJson,
} from "./security.js";

function parseBody<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError("Invalid Stage 5 API payload", {
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

const UpdateRouteRuleSchema = z
  .object({
    preferredProviderId: z.string().trim().max(64).nullable().optional(),
    preferredModel: z.string().trim().max(120).nullable().optional(),
    fallbackProviderIds: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
    minContextTokens: z.number().int().min(512).max(2_000_000).nullable().optional(),
    maxLatencyMs: z.number().int().min(500).max(300_000).nullable().optional(),
  })
  .strict();

const TestModelBodySchema = z
  .object({
    profile: z
      .enum([
        "CLASSIFICATION",
        "STRUCTURED_EXTRACTION",
        "SUMMARIZATION",
        "COMPLEX_PLANNING",
        "CODE_ANALYSIS",
        "EXERCISE_GENERATION",
        "DEEP_RESEARCH",
        "EMBEDDINGS",
      ])
      .default("SUMMARIZATION"),
    prompt: z.string().trim().min(2).max(4_000),
    providerId: z.string().trim().max(64).optional(),
    model: z.string().trim().max(120).optional(),
  })
  .strict();

const ProcessMediaFileSchema = z
  .object({
    filePath: z.string().trim().min(1).max(1_000),
    title: z.string().trim().max(200).optional(),
    projectId: z.string().trim().max(128).nullable().optional(),
    sourceUrl: z.string().trim().max(1_000).nullable().optional(),
    model: z.enum(["tiny", "base", "small", "medium", "large-v3"]).optional(),
    language: z.string().trim().max(16).optional(),
  })
  .strict();

const ProcessTranscriptBodySchema = z
  .object({
    title: z.string().trim().min(2).max(200),
    transcript: z.string().trim().min(5).max(120_000),
    sourceUrl: z.string().trim().max(1_000).nullable().optional(),
    projectId: z.string().trim().max(128).nullable().optional(),
    language: z.string().trim().max(16).optional(),
    origin: z.enum(["YOUTUBE_CAPTIONS", "USER_TRANSCRIPT", "AUTHORIZED_MEDIA"]).optional(),
  })
  .strict();

const HybridSearchBodySchema = z
  .object({
    query: z.string().trim().min(1).max(1_000),
    mode: z.enum(["HYBRID", "FTS_ONLY", "SEMANTIC_ONLY"]).optional(),
    projectId: z.string().trim().max(128).nullable().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const UpdateWeightsBodySchema = z
  .object({
    ftsWeight: z.number().min(0).max(1).optional(),
    semanticWeight: z.number().min(0).max(1).optional(),
    recencyWeight: z.number().min(0).max(1).optional(),
    projectAffinityWeight: z.number().min(0).max(1).optional(),
    provenanceWeight: z.number().min(0).max(1).optional(),
  })
  .strict();

const UpdateDomainPolicySchema = z
  .object({
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    blockedDomains: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
    allowDownloads: z.boolean().optional(),
    maxRedirects: z.number().int().min(0).max(20).optional(),
    maxSessionMinutes: z.number().int().min(1).max(60).optional(),
    maxStepsPerSession: z.number().int().min(1).max(200).optional(),
    requireApprovalForUnknownDomains: z.boolean().optional(),
  })
  .strict();

const OpenSessionSchema = z
  .object({
    projectId: z.string().trim().max(128).nullable().optional(),
    workId: z.string().trim().max(128).nullable().optional(),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
    maxMinutes: z.number().int().min(1).max(60).optional(),
  })
  .strict();

const BrowserNavigateSchema = z
  .object({
    url: z.string().trim().min(4).max(2_000),
    approvalId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const BrowserFillSchema = z
  .object({
    selector: z.string().trim().min(1).max(300),
    value: z.string().max(4_000),
    labelHint: z.string().max(200).optional(),
    approvalId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const BrowserClickSchema = z
  .object({
    selector: z.string().trim().min(1).max(300),
    labelHint: z.string().max(200).optional(),
    approvalId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const ApproveComputerUseActionSchema = z
  .object({
    note: z.string().max(500).optional(),
  })
  .strict();

const InstallStartupSchema = z
  .object({
    mode: z.enum(["DAEMON_ONLY", "DAEMON_AND_UI"]).optional(),
  })
  .strict();

const KnowledgeExperienceBodySchema = z
  .object({
    userObjective: z.string().trim().min(4).max(2_000),
    projectId: z.string().trim().max(128).optional(),
    learningGoalTitle: z.string().trim().max(140).optional(),
    currentLevel: z.enum(["BEGINNER", "INTERMEDIATE", "ADVANCED"]).optional(),
    targetLevel: z.enum(["INTERMEDIATE", "ADVANCED", "EXPERT"]).optional(),
    sourceIds: z.array(z.string().trim().min(1)).max(30).optional(),
    semanticQuery: z.string().trim().max(500).optional(),
    scheduleNextIntervalMinutes: z.number().int().min(15).max(43_200).optional(),
  })
  .strict();

const CompleteMilestoneSchema = z
  .object({
    evidence: z.string().trim().min(2).max(500),
  })
  .strict();

/**
 * Local API routes for Stage 5: Intelligence Center, Audiovisual Studio, Semantic Hybrid Search,
 * Computer Use Gateway, Windows Startup Integration, Goal Manager, Diagnostics & Knowledge Experience.
 */
export async function handleStage5ApiRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  runtime: SynapseRuntime,
  auth: LocalApiAuthContext,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // --- Intelligence Center & Provider Router ---
  if (pathname === "/api/intelligence/summary" && method === "GET") {
    const routes = runtime.providerRouter.listRouteRules();
    const performance = runtime.providerRouter.getPerformanceSummary();
    const recentTelemetry = runtime.providerRouter.listTelemetry({ limit: 25 });
    const defaultDecision = await runtime.providerRouter.route("CLASSIFICATION");
    sendJson(res, 200, {
      allowPaidProviders: runtime.providerRouter.isPaidAllowed(),
      activeStreams: runtime.providerRouter.listActiveStreamIds(),
      defaultDecision,
      routes,
      performance,
      recentTelemetry,
    });
    return true;
  }

  const routeRuleMatch = /^\/api\/intelligence\/routes\/([A-Z_]+)$/.exec(pathname);
  if (routeRuleMatch && method === "PATCH") {
    const profile = routeRuleMatch[1] as ModelTaskProfile;
    if (!ALL_MODEL_TASK_PROFILES.includes(profile)) {
      throw new ValidationError(`Unknown model task profile '${profile}'`);
    }
    const body = parseBody(UpdateRouteRuleSchema, await readJsonBody(req));
    const updated = runtime.providerRouter.saveRouteRule(profile, body);
    sendJson(res, 200, { rule: updated });
    return true;
  }

  if (pathname === "/api/intelligence/test-model" && method === "POST") {
    const body = parseBody(TestModelBodySchema, await readJsonBody(req));
    const decision = await runtime.providerRouter.route(body.profile, {
      providerId: body.providerId,
      model: body.model,
    });
    if (decision.strategy !== "LOCAL_LLM") {
      sendJson(res, 200, {
        decision,
        executed: false,
        outputText: null,
        note: decision.reason,
      });
      return true;
    }
    const result = await runtime.providerRouter.invokeText({
      profile: body.profile,
      systemInstruction: "Answer concisely and factually.",
      prompt: body.prompt,
      providerId: body.providerId,
      model: body.model,
    });
    sendJson(res, 200, {
      decision: result.decision,
      executed: true,
      outputText: result.outputText,
      latencyMs: result.latencyMs,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      streamId: result.streamId,
    });
    return true;
  }

  const cancelStreamMatch = /^\/api\/intelligence\/streams\/([^/]+)\/cancel$/.exec(pathname);
  if (cancelStreamMatch && method === "POST") {
    const cancelled = runtime.providerRouter.cancelStream(
      decodeURIComponent(cancelStreamMatch[1] ?? ""),
    );
    sendJson(res, 200, { cancelled });
    return true;
  }

  // --- Audio & Video Studio ---
  if (pathname === "/api/media/environment" && method === "GET") {
    sendJson(res, 200, { environment: runtime.audiovisualPipeline.getEnvironmentStatus() });
    return true;
  }

  if (pathname === "/api/media/assets" && method === "GET") {
    const q = url.searchParams.get("q")?.trim();
    const projectId = url.searchParams.get("projectId") ?? undefined;
    const assets = q
      ? runtime.audiovisualPipeline.searchTranscripts(q, 40)
      : runtime.audiovisualPipeline.listAssets({ projectId, limit: 50 });
    sendJson(res, 200, { assets });
    return true;
  }

  if (pathname === "/api/media/process-file" && method === "POST") {
    const body = parseBody(ProcessMediaFileSchema, await readJsonBody(req));
    const spec = {
      operation: "api.media.process_file",
      category: "file" as const,
      input: { filePath: body.filePath, projectId: body.projectId ?? null },
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const asset = await runtime.audiovisualPipeline.processLocalMediaFile(body);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 201, { asset });
    return true;
  }

  if (pathname === "/api/media/process-transcript" && method === "POST") {
    const body = parseBody(ProcessTranscriptBodySchema, await readJsonBody(req));
    const asset = await runtime.audiovisualPipeline.processAuthorizedTranscript(body);
    sendJson(res, 201, { asset });
    return true;
  }

  // --- Semantic Knowledge & Hybrid Search ---
  if (pathname === "/api/semantic/status" && method === "GET") {
    const status = await runtime.hybridSearch.getIndexStatus();
    sendJson(res, 200, { status });
    return true;
  }

  if (pathname === "/api/semantic/search" && method === "POST") {
    const body = parseBody(HybridSearchBodySchema, await readJsonBody(req));
    const result = await runtime.hybridSearch.search(body);
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === "/api/semantic/reindex" && method === "POST") {
    const report = await runtime.semanticAdapter.reindexAll({ onlyMissingOrStale: false });
    sendJson(res, 200, report);
    return true;
  }

  if (pathname === "/api/semantic/weights" && method === "PATCH") {
    const body = parseBody(UpdateWeightsBodySchema, await readJsonBody(req));
    const weights = runtime.hybridSearch.updateWeights(body);
    sendJson(res, 200, { weights });
    return true;
  }

  // --- Computer Use Gateway ---
  if (pathname === "/api/computer-use/status" && method === "GET") {
    sendJson(res, 200, {
      capabilities: runtime.computerUseGateway.getCapabilitiesStatus(),
      sessions: runtime.computerUseGateway.listSessions(undefined, 25),
      actions: runtime.computerUseGateway.listActions({ limit: 40 }),
    });
    return true;
  }

  if (pathname === "/api/computer-use/policy" && method === "PATCH") {
    const body = parseBody(UpdateDomainPolicySchema, await readJsonBody(req));
    const spec = {
      operation: "api.computer_use.update_policy",
      category: "system" as const,
      input: body as Record<string, unknown>,
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const policy = runtime.computerUseGateway.updateDomainPolicy(body);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { policy });
    return true;
  }

  const cuApproveMatch = /^\/api\/computer-use\/actions\/([^/]+)\/approve$/.exec(pathname);
  if (cuApproveMatch && method === "POST") {
    const actionId = decodeURIComponent(cuApproveMatch[1] ?? "");
    const body = parseBody(ApproveComputerUseActionSchema, await readJsonBody(req));
    const spec = {
      operation: "api.computer_use.approve_action",
      category: "system" as const,
      input: { actionId },
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const action = runtime.computerUseGateway.approvePendingAction({
      actionId,
      decidedBy: auth.actorId,
      note: body.note,
    });
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { action });
    return true;
  }

  if (pathname === "/api/computer-use/sessions" && method === "POST") {
    const body = parseBody(OpenSessionSchema, await readJsonBody(req));
    const session = await runtime.computerUseGateway.openSession(body);
    recordApiMutationAudit(runtime, auth, {
      operation: "api.computer_use.open_session",
      category: "system",
      input: { sessionId: session.id, allowedDomains: session.allowedDomains },
    });
    sendJson(res, 201, { session });
    return true;
  }

  if (pathname === "/api/computer-use/sessions/stop-all" && method === "POST") {
    const stoppedCount = await runtime.computerUseGateway.stopAllSessions(
      "Stopped via Workspace UI",
    );
    sendJson(res, 200, { stoppedCount });
    return true;
  }

  const sessionActionMatch =
    /^\/api\/computer-use\/sessions\/([^/]+)\/(stop|navigate|inspect|extract|fill|click|screenshot)$/.exec(
      pathname,
    );
  if (sessionActionMatch && method === "POST") {
    const sid = decodeURIComponent(sessionActionMatch[1] ?? "");
    const op = sessionActionMatch[2];
    if (op === "stop") {
      const session = await runtime.computerUseGateway.stopSession(sid, "Stopped via API");
      sendJson(res, 200, { session });
      return true;
    }
    if (op === "navigate") {
      const body = parseBody(BrowserNavigateSchema, await readJsonBody(req));
      const out = await runtime.computerUseGateway.navigate(sid, body.url, {
        approvalId: body.approvalId,
      });
      sendJson(res, 200, out);
      return true;
    }
    if (op === "inspect") {
      const out = await runtime.computerUseGateway.inspect(sid);
      sendJson(res, 200, out);
      return true;
    }
    if (op === "extract") {
      const out = await runtime.computerUseGateway.extract(sid);
      sendJson(res, 200, out);
      return true;
    }
    if (op === "fill") {
      const body = parseBody(BrowserFillSchema, await readJsonBody(req));
      const action = await runtime.computerUseGateway.fill(sid, body.selector, body.value, {
        labelHint: body.labelHint,
        approvalId: body.approvalId,
      });
      sendJson(res, 200, { action });
      return true;
    }
    if (op === "click") {
      const body = parseBody(BrowserClickSchema, await readJsonBody(req));
      const action = await runtime.computerUseGateway.click(sid, body.selector, {
        labelHint: body.labelHint,
        approvalId: body.approvalId,
      });
      sendJson(res, 200, { action });
      return true;
    }
    if (op === "screenshot") {
      const action = await runtime.computerUseGateway.captureBrowserScreenshot(sid, "ui-shot");
      sendJson(res, 200, { action });
      return true;
    }
  }

  if (pathname === "/api/computer-use/desktop/inspect" && method === "POST") {
    const spec = {
      operation: "api.computer_use.desktop_inspect",
      category: "system" as const,
      input: {},
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const out = await runtime.computerUseGateway.inspectDesktopWindows();
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, out);
    return true;
  }

  // --- Windows System Startup & Autonomous Diagnostics ---
  if (pathname === "/api/system/startup" && method === "GET") {
    sendJson(res, 200, { startup: runtime.windowsStartupManager.getStatus() });
    return true;
  }

  if (pathname === "/api/system/startup/install" && method === "POST") {
    const body = parseBody(InstallStartupSchema, await readJsonBody(req));
    const spec = {
      operation: "api.system.startup.install",
      category: "system" as const,
      input: { mode: body.mode ?? "DAEMON_ONLY" },
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const startup = runtime.windowsStartupManager.installStartup({ mode: body.mode });
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { startup });
    return true;
  }

  if (pathname === "/api/system/startup/uninstall" && method === "POST") {
    const spec = {
      operation: "api.system.startup.uninstall",
      category: "system" as const,
      input: {},
      requiresHumanHighRisk: true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const startup = runtime.windowsStartupManager.uninstallStartup();
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { startup });
    return true;
  }

  if (pathname === "/api/system/diagnostics" && method === "GET") {
    const report = await runtime.diagnosticsService.runDiagnostics();
    sendJson(res, 200, { report });
    return true;
  }

  // --- Long-Term Goal Manager ---
  if (pathname === "/api/goals" && method === "GET") {
    sendJson(res, 200, { goals: runtime.goalManager.listGoals() });
    return true;
  }

  if (pathname === "/api/goals" && method === "POST") {
    const body = parseBody(CreateLongTermGoalSchema, await readJsonBody(req));
    const goal = runtime.goalManager.createGoal(body);
    sendJson(res, 201, { goal });
    return true;
  }

  const msMatch = /^\/api\/goals\/([^/]+)\/milestones\/([^/]+)\/complete$/.exec(pathname);
  if (msMatch && method === "POST") {
    const body = parseBody(CompleteMilestoneSchema, await readJsonBody(req));
    const goal = runtime.goalManager.completeMilestone(
      decodeURIComponent(msMatch[1] ?? ""),
      decodeURIComponent(msMatch[2] ?? ""),
      body.evidence,
    );
    sendJson(res, 200, { goal });
    return true;
  }

  // --- Stage 5 Autonomous Knowledge Experience ---
  if (pathname === "/api/radar/experience" && method === "POST") {
    const body = parseBody(KnowledgeExperienceBodySchema, await readJsonBody(req));
    const report = await runtime.knowledgeRadar.runKnowledgeExperience(body);
    sendJson(res, 200, { report });
    return true;
  }

  return false;
}
