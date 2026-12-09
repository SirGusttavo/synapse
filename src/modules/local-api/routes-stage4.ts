import type http from "node:http";
import { z } from "zod";
import { ValidationError } from "../../kernel/errors.js";
import type { AutonomyMode, SourceStatus, SourceType } from "../../kernel/stage4-types.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import {
  CreateScheduleInputSchema,
  UpdateResourceLimitsSchema,
  UpdateScheduleInputSchema,
} from "../autonomy/index.js";
import { UpdateNotificationPrefsSchema } from "../briefing/index.js";
import {
  CreateLearningGoalSchema,
  SubmitExerciseAnswerSchema,
} from "../learning-intelligence/index.js";
import { RegisterSourceInputSchema, RegisterTopicInputSchema } from "../research-engine/index.js";
import {
  authorizeApiMutation,
  type LocalApiAuthContext,
  readJsonBody,
  recordApiMutationAudit,
  sendJson,
} from "./security.js";

const SetDaemonModeSchema = z
  .object({
    mode: z.enum(["OBSERVE", "PREPARE", "EXECUTE"]),
  })
  .strict();

const RunRadarBodySchema = z
  .object({
    autonomyMode: z.enum(["OBSERVE", "PREPARE", "EXECUTE"]).optional(),
    sourceIds: z.array(z.string().trim().min(1)).max(50).optional(),
    goalIds: z.array(z.string().trim().min(1)).max(20).optional(),
    generateBriefing: z.boolean().optional(),
    forceAll: z.boolean().optional(),
  })
  .strict();

const GenerateExerciseBodySchema = z
  .object({
    moduleId: z.string().trim().min(1),
    kind: z
      .enum(["CONCEPTUAL", "SQL", "LOGIC", "PYTHON", "CASE_STUDY", "PRACTICAL_PROJECT", "REVIEW"])
      .optional(),
  })
  .strict();

const GenerateBriefingBodySchema = z
  .object({
    periodStart: z.string().datetime().optional(),
    periodEnd: z.string().datetime().optional(),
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

export async function handleStage4ApiRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  runtime: SynapseRuntime,
  auth: LocalApiAuthContext,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // --- Autonomy Center, Daemon & Resource Monitor ---
  if (method === "GET" && pathname === "/api/autonomy/status") {
    const daemon = runtime.daemon.getStatus();
    const resources = runtime.resourceManager.getSnapshot();
    const schedules = runtime.scheduler.listSchedules();
    const activeRuns = runtime.scheduler.listRuns({ limit: 15 });
    const activeLeases = runtime.leaseManager.listActiveLeases();
    sendJson(res, 200, {
      daemon,
      resources,
      schedulesSummary: {
        total: schedules.length,
        active: schedules.filter((s) => s.status === "ACTIVE").length,
        paused: schedules.filter((s) => s.status === "PAUSED").length,
      },
      recentRuns: activeRuns,
      activeLeases,
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/autonomy/daemon/start") {
    const state = await runtime.daemon.start();
    sendJson(res, 200, { daemon: state });
    return true;
  }

  if (method === "POST" && pathname === "/api/autonomy/daemon/stop") {
    const state = await runtime.daemon.stop();
    sendJson(res, 200, { daemon: state });
    return true;
  }

  if (method === "POST" && pathname === "/api/autonomy/daemon/pause") {
    const state = runtime.daemon.pause();
    sendJson(res, 200, { daemon: state });
    return true;
  }

  if (method === "POST" && pathname === "/api/autonomy/daemon/resume") {
    const state = runtime.daemon.resume();
    sendJson(res, 200, { daemon: state });
    return true;
  }

  if (method === "POST" && pathname === "/api/autonomy/daemon/mode") {
    const body = parseBody(SetDaemonModeSchema, await readJsonBody(req));
    const spec = {
      operation: "api.autonomy.daemon.set_mode",
      category: "system" as const,
      input: { mode: body.mode },
      requiresHumanHighRisk: body.mode === "EXECUTE",
    };
    authorizeApiMutation(runtime, auth, spec);
    const state = runtime.daemon.setAutonomyMode(body.mode as AutonomyMode);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { daemon: state });
    return true;
  }

  if (method === "GET" && pathname === "/api/autonomy/daemon/logs") {
    const lines = Number(url.searchParams.get("lines") ?? "80");
    sendJson(res, 200, { logs: runtime.daemon.readLogs(Number.isFinite(lines) ? lines : 80) });
    return true;
  }

  if (method === "GET" && pathname === "/api/resources") {
    sendJson(res, 200, {
      snapshot: runtime.resourceManager.getSnapshot(),
      history: runtime.resourceManager.listUsageHistory(50),
    });
    return true;
  }

  if (method === "PATCH" && pathname === "/api/resources/limits") {
    const body = parseBody(UpdateResourceLimitsSchema, await readJsonBody(req));
    const spec = {
      operation: "api.resources.update_limits",
      category: "system" as const,
      input: body as Record<string, unknown>,
      requiresHumanHighRisk: body.allowPaidProviders === true,
    };
    authorizeApiMutation(runtime, auth, spec);
    const limits = runtime.resourceManager.updateLimits(body);
    recordApiMutationAudit(runtime, auth, spec, "SUCCEEDED");
    sendJson(res, 200, { limits, snapshot: runtime.resourceManager.getSnapshot() });
    return true;
  }

  // --- Schedules / Automations ---
  if (method === "GET" && pathname === "/api/schedules") {
    const schedules = runtime.scheduler.listSchedules();
    const runs = runtime.scheduler.listRuns({ limit: 40 });
    sendJson(res, 200, { schedules, runs });
    return true;
  }

  if (method === "POST" && pathname === "/api/schedules") {
    const body = parseBody(CreateScheduleInputSchema, await readJsonBody(req));
    const schedule = runtime.scheduler.createSchedule(body);
    sendJson(res, 201, { schedule });
    return true;
  }

  const schedIdMatch = /^\/api\/schedules\/([^/]+)$/.exec(pathname);
  if (schedIdMatch) {
    const id = decodeURIComponent(schedIdMatch[1] ?? "");
    if (method === "GET") {
      const schedule = runtime.scheduler.getScheduleOrThrow(id);
      const runs = runtime.scheduler.listRuns({ scheduleId: id, limit: 30 });
      sendJson(res, 200, { schedule, runs });
      return true;
    }
    if (method === "PATCH") {
      const body = parseBody(UpdateScheduleInputSchema, await readJsonBody(req));
      const schedule = runtime.scheduler.updateSchedule(id, body);
      sendJson(res, 200, { schedule });
      return true;
    }
    if (method === "DELETE") {
      const deleted = runtime.scheduler.deleteSchedule(id);
      sendJson(res, 200, { deleted });
      return true;
    }
  }

  const schedActionMatch = /^\/api\/schedules\/([^/]+)\/(pause|resume|disable|run-now)$/.exec(
    pathname,
  );
  if (method === "POST" && schedActionMatch) {
    const id = decodeURIComponent(schedActionMatch[1] ?? "");
    const action = schedActionMatch[2];
    if (action === "pause") {
      sendJson(res, 200, { schedule: runtime.scheduler.pauseSchedule(id) });
      return true;
    }
    if (action === "resume") {
      sendJson(res, 200, { schedule: runtime.scheduler.resumeSchedule(id) });
      return true;
    }
    if (action === "disable") {
      sendJson(res, 200, { schedule: runtime.scheduler.disableSchedule(id) });
      return true;
    }
    if (action === "run-now") {
      const run = await runtime.scheduler.runNow(id);
      sendJson(res, 200, { run, schedule: runtime.scheduler.getScheduleOrThrow(id) });
      return true;
    }
  }

  // --- Research Hub (Sources, Topics, Discoveries & Radar) ---
  if (method === "GET" && pathname === "/api/research/sources") {
    const status = (url.searchParams.get("status") as SourceStatus | null) ?? undefined;
    const type = (url.searchParams.get("type") as SourceType | null) ?? undefined;
    sendJson(res, 200, { sources: runtime.researchEngine.listSources({ status, type }) });
    return true;
  }

  if (method === "POST" && pathname === "/api/research/sources") {
    const body = parseBody(RegisterSourceInputSchema, await readJsonBody(req));
    const source = runtime.researchEngine.registerSource(body);
    sendJson(res, 201, { source });
    return true;
  }

  const sourceIdMatch = /^\/api\/research\/sources\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && sourceIdMatch) {
    const id = decodeURIComponent(sourceIdMatch[1] ?? "");
    sendJson(res, 200, { deleted: runtime.researchEngine.deleteSource(id) });
    return true;
  }

  const sourcePollMatch = /^\/api\/research\/sources\/([^/]+)\/poll$/.exec(pathname);
  if (method === "POST" && sourcePollMatch) {
    const id = decodeURIComponent(sourcePollMatch[1] ?? "");
    const outcome = await runtime.researchEngine.pollSource(id);
    const ingested = await runtime.knowledgePipeline.ingestPendingDiscoveries(25);
    sendJson(res, 200, { outcome, ingestedCount: ingested.length });
    return true;
  }

  if (method === "GET" && pathname === "/api/research/topics") {
    sendJson(res, 200, { topics: runtime.researchEngine.listTopics() });
    return true;
  }

  if (method === "POST" && pathname === "/api/research/topics") {
    const body = parseBody(RegisterTopicInputSchema, await readJsonBody(req));
    const topic = runtime.researchEngine.registerTopic(body);
    sendJson(res, 201, { topic });
    return true;
  }

  const topicIdMatch = /^\/api\/research\/topics\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && topicIdMatch) {
    const id = decodeURIComponent(topicIdMatch[1] ?? "");
    sendJson(res, 200, { deleted: runtime.researchEngine.deleteTopic(id) });
    return true;
  }

  if (method === "GET" && pathname === "/api/research/discoveries") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    sendJson(res, 200, {
      discoveries: runtime.researchEngine.listDiscovered({
        limit: Number.isFinite(limit) ? limit : 50,
      }),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/radar/run") {
    const body = parseBody(RunRadarBodySchema, await readJsonBody(req));
    const report = await runtime.knowledgeRadar.runCycle(body);
    sendJson(res, 200, { report });
    return true;
  }

  // --- Knowledge Library (FTS5 Search, Items, Versions, Relations) ---
  if (method === "GET" && pathname === "/api/knowledge") {
    const q = (url.searchParams.get("q") ?? "").trim();
    const sourceType = (url.searchParams.get("sourceType") as SourceType | null) ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? "50");
    if (q) {
      const hits = runtime.knowledgePipeline.search(q, Number.isFinite(limit) ? limit : 50);
      sendJson(res, 200, {
        query: q,
        hits,
        items: hits.map((h) => h.item),
        relations: runtime.knowledgePipeline.listRelations(),
      });
      return true;
    }
    const items = runtime.knowledgePipeline.listItems({
      sourceType,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    sendJson(res, 200, {
      items,
      relations: runtime.knowledgePipeline.listRelations(),
    });
    return true;
  }

  const knowledgeIdMatch = /^\/api\/knowledge\/([^/]+)$/.exec(pathname);
  if (method === "GET" && knowledgeIdMatch) {
    const id = decodeURIComponent(knowledgeIdMatch[1] ?? "");
    const item = runtime.knowledgePipeline.getItemOrThrow(id);
    const versions = runtime.knowledgePipeline.listVersions(id);
    const relations = runtime.knowledgePipeline.listRelations(id);
    sendJson(res, 200, { item, versions, relations });
    return true;
  }

  // --- Learning Intelligence Center ---
  if (method === "GET" && pathname === "/api/learning/goals") {
    const goals = runtime.learningEngine.listGoals();
    const enriched = goals.map((g) => ({
      goal: g,
      plan: runtime.learningEngine.getLatestPlan(g.id),
      exercises: runtime.learningEngine.listExercises({ goalId: g.id }),
      progress: runtime.learningEngine.listProgress(g.id),
      adaptations: runtime.learningEngine.listAdaptations(g.id),
    }));
    sendJson(res, 200, { goals: enriched });
    return true;
  }

  if (method === "POST" && pathname === "/api/learning/goals") {
    const body = parseBody(CreateLearningGoalSchema, await readJsonBody(req));
    const goal = runtime.learningEngine.createGoal(body);
    const plan = runtime.learningEngine.generateStudyPlan(goal.id);
    sendJson(res, 201, { goal, plan });
    return true;
  }

  const goalPlanMatch = /^\/api\/learning\/goals\/([^/]+)\/plan$/.exec(pathname);
  if (method === "POST" && goalPlanMatch) {
    const goalId = decodeURIComponent(goalPlanMatch[1] ?? "");
    const plan = runtime.learningEngine.generateStudyPlan(goalId);
    sendJson(res, 200, { plan });
    return true;
  }

  const goalExMatch = /^\/api\/learning\/goals\/([^/]+)\/exercises$/.exec(pathname);
  if (method === "POST" && goalExMatch) {
    const goalId = decodeURIComponent(goalExMatch[1] ?? "");
    const body = parseBody(GenerateExerciseBodySchema, await readJsonBody(req));
    const exercise = runtime.learningEngine.generateExerciseForModule(
      goalId,
      body.moduleId,
      null,
      body.kind,
    );
    sendJson(res, 201, { exercise });
    return true;
  }

  const exSubmitMatch = /^\/api\/learning\/exercises\/([^/]+)\/submit$/.exec(pathname);
  if (method === "POST" && exSubmitMatch) {
    const exerciseId = decodeURIComponent(exSubmitMatch[1] ?? "");
    const body = parseBody(SubmitExerciseAnswerSchema, await readJsonBody(req));
    const result = runtime.learningEngine.submitExerciseAnswer(exerciseId, body.answer);
    sendJson(res, 200, result);
    return true;
  }

  // --- Daily Briefings & Notification Center ---
  if (method === "GET" && pathname === "/api/briefings") {
    const q = url.searchParams.get("q") ?? undefined;
    const briefings = runtime.dailyBriefing.list({ q, limit: 30 });
    sendJson(res, 200, { latest: briefings[0] ?? null, briefings });
    return true;
  }

  if (method === "POST" && pathname === "/api/briefings/generate") {
    const body = parseBody(GenerateBriefingBodySchema, await readJsonBody(req));
    const briefing = runtime.dailyBriefing.generate({
      periodStart: body.periodStart,
      periodEnd: body.periodEnd,
      notify: true,
    });
    sendJson(res, 201, { briefing });
    return true;
  }

  const briefingExportMatch = /^\/api\/briefings\/([^/]+)\/export$/.exec(pathname);
  if (method === "GET" && briefingExportMatch) {
    const id = decodeURIComponent(briefingExportMatch[1] ?? "");
    const format = url.searchParams.get("format") ?? "markdown";
    const found = runtime.dailyBriefing.findById(id);
    if (!found) {
      throw new ValidationError(`Briefing '${id}' not found`);
    }
    if (format === "html") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(runtime.dailyBriefing.exportHtml(id));
      return true;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.end(found.markdown);
    return true;
  }

  if (method === "GET" && pathname === "/api/notifications") {
    const unreadOnly = url.searchParams.get("unreadOnly") === "true";
    sendJson(res, 200, {
      notifications: runtime.notificationCenter.list({ unreadOnly, limit: 60 }),
      preferences: runtime.notificationCenter.getPreferences(),
    });
    return true;
  }

  if (method === "PATCH" && pathname === "/api/notifications/preferences") {
    const body = parseBody(UpdateNotificationPrefsSchema, await readJsonBody(req));
    sendJson(res, 200, { preferences: runtime.notificationCenter.updatePreferences(body) });
    return true;
  }

  const notifActionMatch = /^\/api\/notifications\/([^/]+)\/(read|dismiss)$/.exec(pathname);
  if (method === "POST" && notifActionMatch) {
    const id = decodeURIComponent(notifActionMatch[1] ?? "");
    const verb = notifActionMatch[2];
    const ok =
      verb === "read"
        ? runtime.notificationCenter.markRead(id)
        : runtime.notificationCenter.dismiss(id);
    sendJson(res, 200, { ok });
    return true;
  }

  return false;
}
