import crypto from "node:crypto";
import { z } from "zod";
import { SchedulerError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  AutonomyMode,
  MissedRunPolicy,
  ScheduleJobKind,
  ScheduleKind,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleStatus,
} from "../../kernel/stage4-types.js";
import type { SqliteSchedulerRepository } from "../../storage/index.js";
import type { AuditService } from "../audit/index.js";
import { redactText } from "../security/index.js";
import type { AutonomyGovernance } from "./autonomy-policy.js";
import type { ProcessLeaseManager } from "./lease-manager.js";
import type { ResourceManager } from "./resource-manager.js";

const AUTONOMY_RANK: Readonly<Record<AutonomyMode, number>> = {
  OBSERVE: 0,
  PREPARE: 1,
  EXECUTE: 2,
};

function mostRestrictiveAutonomyMode(a: AutonomyMode, b: AutonomyMode): AutonomyMode {
  return AUTONOMY_RANK[a] <= AUTONOMY_RANK[b] ? a : b;
}

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const CreateScheduleInputSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    objective: z.string().trim().min(1).max(2_000),
    jobKind: z.enum(["WORK_PLAN", "KNOWLEDGE_RADAR", "DAILY_BRIEFING", "LEARNING_REVIEW"]),
    scheduleKind: z.enum(["ONCE", "INTERVAL", "DAILY", "WEEKLY", "EVENT"]),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    autonomyMode: z.enum(["OBSERVE", "PREPARE", "EXECUTE"]).optional().default("OBSERVE"),
    allowedProviderId: z.string().trim().min(1).max(64).nullable().optional(),
    approvalPolicy: z
      .enum(["AUTO_IN_MODE", "ALWAYS_APPROVE", "APPROVE_ON_MUTATION"])
      .optional()
      .default("APPROVE_ON_MUTATION"),
    missedRunPolicy: z
      .enum(["SKIP", "RUN_ONCE", "RUN_IF_RELEVANT", "REQUIRE_APPROVAL"])
      .optional()
      .default("RUN_ONCE"),
    timezone: z.string().trim().min(1).max(64).optional().default("local"),
    intervalMinutes: z.number().int().min(1).max(43_200).nullable().optional(),
    timeOfDay: z
      .string()
      .regex(TIME_OF_DAY_RE, "Expected HH:MM (00:00..23:59)")
      .nullable()
      .optional(),
    dayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
    runAt: z.string().datetime().nullable().optional(),
    eventTrigger: z.string().trim().min(1).max(80).nullable().optional(),
    maxDurationMs: z.number().int().min(1_000).max(3_600_000).optional().default(120_000),
    maxRetries: z.number().int().min(0).max(5).optional().default(1),
    payload: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .strict();

export type CreateScheduleInput = z.input<typeof CreateScheduleInputSchema>;

export const UpdateScheduleInputSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    objective: z.string().trim().min(1).max(2_000).optional(),
    autonomyMode: z.enum(["OBSERVE", "PREPARE", "EXECUTE"]).optional(),
    allowedProviderId: z.string().trim().min(1).max(64).nullable().optional(),
    approvalPolicy: z.enum(["AUTO_IN_MODE", "ALWAYS_APPROVE", "APPROVE_ON_MUTATION"]).optional(),
    missedRunPolicy: z.enum(["SKIP", "RUN_ONCE", "RUN_IF_RELEVANT", "REQUIRE_APPROVAL"]).optional(),
    intervalMinutes: z.number().int().min(1).max(43_200).nullable().optional(),
    timeOfDay: z.string().regex(TIME_OF_DAY_RE).nullable().optional(),
    dayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
    maxDurationMs: z.number().int().min(1_000).max(3_600_000).optional(),
    maxRetries: z.number().int().min(0).max(5).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type UpdateScheduleInput = z.input<typeof UpdateScheduleInputSchema>;

export interface ScheduleDispatchContext {
  schedule: ScheduleRecord;
  run: ScheduleRunRecord;
  signal: AbortSignal;
}

export interface ScheduleDispatchResult {
  workId?: string | null;
  summary: string;
  waitingApproval?: boolean;
}

export type ScheduleDispatcher = (ctx: ScheduleDispatchContext) => Promise<ScheduleDispatchResult>;

/**
 * Computes the next wall-clock occurrence for a schedule relative to `from`.
 * Uses local calendar arithmetic so DST transitions and clock adjustments stay predictable.
 */
export function computeNextRunAt(
  spec: {
    scheduleKind: ScheduleKind;
    intervalMinutes: number | null;
    timeOfDay: string | null;
    dayOfWeek: number | null;
    runAt: string | null;
  },
  from: Date = new Date(),
): string | null {
  if (spec.scheduleKind === "EVENT") {
    return null;
  }

  if (spec.scheduleKind === "ONCE") {
    if (!spec.runAt) return null;
    return Date.parse(spec.runAt) > from.getTime() ? spec.runAt : null;
  }

  if (spec.scheduleKind === "INTERVAL") {
    const mins = Math.max(1, spec.intervalMinutes ?? 60);
    return new Date(from.getTime() + mins * 60_000).toISOString();
  }

  const [hhRaw, mmRaw] = (spec.timeOfDay ?? "08:00").split(":");
  const hh = Number(hhRaw ?? 8);
  const mm = Number(mmRaw ?? 0);

  if (spec.scheduleKind === "DAILY") {
    const candidate = new Date(from.getFullYear(), from.getMonth(), from.getDate(), hh, mm, 0, 0);
    if (candidate.getTime() <= from.getTime()) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.toISOString();
  }

  // WEEKLY
  const targetDay = spec.dayOfWeek ?? 1; // Monday default
  const candidate = new Date(from.getFullYear(), from.getMonth(), from.getDate(), hh, mm, 0, 0);
  const deltaDays = (targetDay - candidate.getDay() + 7) % 7;
  candidate.setDate(candidate.getDate() + deltaDays);
  if (candidate.getTime() <= from.getTime()) {
    candidate.setDate(candidate.getDate() + 7);
  }
  return candidate.toISOString();
}

export interface PersistentSchedulerOptions {
  repository: SqliteSchedulerRepository;
  leaseManager: ProcessLeaseManager;
  resourceManager: ResourceManager;
  autonomyGovernance: AutonomyGovernance;
  dispatcher: ScheduleDispatcher;
  auditService?: AuditService;
  getDaemonAutonomyMode?: () => AutonomyMode;
  workspaceDir?: string;
  eventBus?: SynapseEventBus;
  /** Grace window before a past due timestamp is classified as a missed run (default 5 min). */
  missedGraceMs?: number;
  /** Relevance max age for RUN_IF_RELEVANT policy (default 12 hours). */
  relevanceWindowMs?: number;
  /** Base backoff delay in ms for retries (default 200ms in tests/runtime). */
  retryBackoffBaseMs?: number;
}

/**
 * Persistent SQLite-backed scheduler with cross-process leases, idempotency keys,
 * missed-run policies, retries with backoff, cancellation, and ResourceManager limits.
 * NEVER executes tools directly — dispatches through WorkEngine / orchestrator callbacks.
 */
export class PersistentScheduler {
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly missedGraceMs: number;
  private readonly relevanceWindowMs: number;
  private readonly retryBackoffBaseMs: number;
  private daemonAutonomyModeProvider?: () => AutonomyMode;

  constructor(private readonly options: PersistentSchedulerOptions) {
    this.missedGraceMs = options.missedGraceMs ?? 5 * 60_000;
    this.relevanceWindowMs = options.relevanceWindowMs ?? 12 * 3_600_000;
    this.retryBackoffBaseMs = options.retryBackoffBaseMs ?? 250;
    this.daemonAutonomyModeProvider = options.getDaemonAutonomyMode;
  }

  public setDaemonAutonomyModeProvider(provider: () => AutonomyMode): void {
    this.daemonAutonomyModeProvider = provider;
  }

  public abortAllRuns(reason = "Runtime shutting down"): number {
    let count = 0;
    for (const [id, ctrl] of this.activeControllers.entries()) {
      ctrl.abort(new Error(reason));
      this.activeControllers.delete(id);
      count += 1;
    }
    return count;
  }

  private recordScheduleAudit(params: {
    schedule: ScheduleRecord;
    effectiveMode: AutonomyMode;
    status: "COMPLETED" | "DENIED" | "FAILED";
    summary?: string | null;
    errorSummary?: string | null;
  }): void {
    this.options.auditService?.record({
      taskId: `sched-${params.schedule.id.slice(0, 12)}`,
      actor: "synapse-daemon",
      operation: `scheduler.${params.schedule.jobKind.toLowerCase()}`,
      category: "system",
      workingDirectory: this.options.workspaceDir ?? process.cwd(),
      input: {
        scheduleId: params.schedule.id,
        name: params.schedule.name,
        scheduleAutonomyMode: params.schedule.autonomyMode,
        effectiveAutonomyMode: params.effectiveMode,
        summary: params.summary ?? null,
      },
      policyLevel: params.effectiveMode === "EXECUTE" ? "CONDITIONAL" : "AUTO",
      policyDecision: params.status === "DENIED" ? "DENIED" : "AUTO",
      approvalStatus: params.status === "DENIED" ? "denied" : "not_required",
      durationMs: 0,
      status: params.status,
      exitCode: params.status === "COMPLETED" ? 0 : 1,
      errorSummary: params.errorSummary ?? null,
    });
  }

  public createSchedule(input: CreateScheduleInput, now: Date = new Date()): ScheduleRecord {
    const parsed = CreateScheduleInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid schedule definition", {
        details: { issues: parsed.error.issues },
      });
    }
    const d = parsed.data;
    if (d.scheduleKind === "ONCE" && !d.runAt) {
      throw new ValidationError("ONCE schedule requires runAt ISO timestamp");
    }
    if (d.scheduleKind === "INTERVAL" && !d.intervalMinutes) {
      throw new ValidationError("INTERVAL schedule requires intervalMinutes");
    }
    if (d.scheduleKind === "EVENT" && !d.eventTrigger) {
      throw new ValidationError("EVENT schedule requires eventTrigger");
    }

    const nowIso = now.toISOString();
    const nextRunAt =
      d.scheduleKind === "ONCE"
        ? (d.runAt ?? null)
        : computeNextRunAt(
            {
              scheduleKind: d.scheduleKind,
              intervalMinutes: d.intervalMinutes ?? null,
              timeOfDay: d.timeOfDay ?? null,
              dayOfWeek: d.dayOfWeek ?? null,
              runAt: d.runAt ?? null,
            },
            now,
          );

    const record: ScheduleRecord = {
      id: crypto.randomUUID(),
      name: d.name,
      objective: d.objective,
      jobKind: d.jobKind as ScheduleJobKind,
      scheduleKind: d.scheduleKind as ScheduleKind,
      status: "ACTIVE",
      projectId: d.projectId ?? null,
      autonomyMode: d.autonomyMode as AutonomyMode,
      allowedProviderId: d.allowedProviderId ?? null,
      approvalPolicy: d.approvalPolicy,
      missedRunPolicy: d.missedRunPolicy as MissedRunPolicy,
      timezone: d.timezone,
      intervalMinutes: d.intervalMinutes ?? null,
      timeOfDay: d.timeOfDay ?? null,
      dayOfWeek: d.dayOfWeek ?? null,
      runAt: d.runAt ?? null,
      eventTrigger: d.eventTrigger ?? null,
      maxDurationMs: d.maxDurationMs,
      maxRetries: d.maxRetries,
      payload: d.payload,
      nextRunAt,
      lastRunAt: null,
      lastRunStatus: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = this.options.repository.saveSchedule(record);
    this.options.eventBus?.emit("schedule:updated", saved);
    return saved;
  }

  public updateSchedule(
    id: string,
    patch: UpdateScheduleInput,
    now: Date = new Date(),
  ): ScheduleRecord {
    const existing = this.getScheduleOrThrow(id);
    const parsed = UpdateScheduleInputSchema.safeParse(patch);
    if (!parsed.success) {
      throw new ValidationError("Invalid schedule update", {
        details: { issues: parsed.error.issues },
      });
    }
    const merged: ScheduleRecord = {
      ...existing,
      ...parsed.data,
      updatedAt: now.toISOString(),
    };
    if (
      merged.status === "ACTIVE" &&
      merged.scheduleKind !== "ONCE" &&
      merged.scheduleKind !== "EVENT"
    ) {
      merged.nextRunAt = computeNextRunAt(merged, now);
    }
    const saved = this.options.repository.saveSchedule(merged);
    this.options.eventBus?.emit("schedule:updated", saved);
    return saved;
  }

  public setStatus(id: string, status: ScheduleStatus, now: Date = new Date()): ScheduleRecord {
    const existing = this.getScheduleOrThrow(id);
    const updated: ScheduleRecord = {
      ...existing,
      status,
      nextRunAt:
        status === "ACTIVE"
          ? existing.nextRunAt && Date.parse(existing.nextRunAt) > now.getTime()
            ? existing.nextRunAt
            : computeNextRunAt(existing, now)
          : existing.nextRunAt,
      updatedAt: now.toISOString(),
    };
    const saved = this.options.repository.saveSchedule(updated);
    this.options.eventBus?.emit("schedule:updated", saved);
    return saved;
  }

  public pauseSchedule(id: string): ScheduleRecord {
    return this.setStatus(id, "PAUSED");
  }

  public resumeSchedule(id: string, now: Date = new Date()): ScheduleRecord {
    return this.setStatus(id, "ACTIVE", now);
  }

  public disableSchedule(id: string): ScheduleRecord {
    return this.setStatus(id, "DISABLED");
  }

  public deleteSchedule(id: string): boolean {
    return this.options.repository.deleteSchedule(id);
  }

  public getScheduleOrThrow(id: string): ScheduleRecord {
    const found = this.options.repository.findScheduleById(id);
    if (!found) {
      throw new SchedulerError(`Schedule '${id}' not found`, { details: { id } });
    }
    return found;
  }

  public listSchedules(filter?: { status?: ScheduleStatus; projectId?: string }): ScheduleRecord[] {
    return this.options.repository.listSchedules(filter);
  }

  public listRuns(filter?: { scheduleId?: string; limit?: number }): ScheduleRunRecord[] {
    return this.options.repository.listRuns(filter);
  }

  public cancelRun(runId: string): boolean {
    const controller = this.activeControllers.get(runId);
    if (!controller) return false;
    controller.abort(new Error("Cancelled by operator"));
    return true;
  }

  public async triggerEvent(
    eventName: string,
    now: Date = new Date(),
  ): Promise<ScheduleRunRecord[]> {
    const matching = this.options.repository.listSchedules({
      status: "ACTIVE",
      eventTrigger: eventName,
    });
    const runs: ScheduleRunRecord[] = [];
    for (const schedule of matching) {
      const run = await this.executeSchedule(schedule, now, {
        scheduledFor: now.toISOString(),
        isMissed: false,
        manual: false,
      });
      if (run) runs.push(run);
    }
    return runs;
  }

  public async runNow(scheduleId: string, now: Date = new Date()): Promise<ScheduleRunRecord> {
    const schedule = this.getScheduleOrThrow(scheduleId);
    const run = await this.executeSchedule(schedule, now, {
      scheduledFor: `manual:${now.toISOString()}:${crypto.randomUUID().slice(0, 8)}`,
      isMissed: false,
      manual: true,
    });
    if (!run) {
      throw new SchedulerError(`Schedule '${scheduleId}' is currently locked by another runner`);
    }
    return run;
  }

  /**
   * Evaluates all due ACTIVE schedules at `now`, applies missed-run policies,
   * acquires cross-process leases, enforces idempotency, and advances `nextRunAt`.
   */
  public async tick(now: Date = new Date()): Promise<ScheduleRunRecord[]> {
    const nowIso = now.toISOString();
    const due = this.options.repository.listDueSchedules(nowIso);
    const results: ScheduleRunRecord[] = [];

    for (const schedule of due) {
      const scheduledFor = schedule.nextRunAt ?? nowIso;
      const lagMs = now.getTime() - Date.parse(scheduledFor);
      const isMissed = lagMs > this.missedGraceMs;

      const run = await this.executeSchedule(schedule, now, {
        scheduledFor,
        isMissed,
        manual: false,
      });
      if (run) {
        results.push(run);
      }
    }

    return results;
  }

  private advanceScheduleAfterTick(
    schedule: ScheduleRecord,
    now: Date,
    lastRunStatus: ScheduleRunRecord["status"],
    manual: boolean,
  ): ScheduleRecord {
    const nextRunAt = manual
      ? schedule.nextRunAt
      : schedule.scheduleKind === "ONCE"
        ? null
        : computeNextRunAt(schedule, now);
    const nextStatus: ScheduleStatus =
      !manual && schedule.scheduleKind === "ONCE" ? "COMPLETED" : schedule.status;

    const updated: ScheduleRecord = {
      ...schedule,
      status: nextStatus,
      nextRunAt,
      lastRunAt: now.toISOString(),
      lastRunStatus,
      updatedAt: now.toISOString(),
    };
    const saved = this.options.repository.saveSchedule(updated);
    this.options.eventBus?.emit("schedule:updated", saved);
    return saved;
  }

  private async executeSchedule(
    schedule: ScheduleRecord,
    now: Date,
    ctx: { scheduledFor: string; isMissed: boolean; manual: boolean },
  ): Promise<ScheduleRunRecord | null> {
    const leaseKey = `schedule:${schedule.id}`;
    const acquired = this.options.leaseManager.tryAcquire(leaseKey, {
      ttlMs: Math.max(30_000, schedule.maxDurationMs + 15_000),
      nowIso: now.toISOString(),
      metadata: { scheduleId: schedule.id, scheduledFor: ctx.scheduledFor },
    });
    if (!acquired.acquired || !acquired.handle) {
      return null;
    }

    const leaseHandle = acquired.handle;
    const idempotencyKey = `sched:${schedule.id}:${ctx.scheduledFor}`;
    const nowIso = now.toISOString();

    try {
      // Handle missed-run policies deterministically without replaying historical backlogs
      if (ctx.isMissed && !ctx.manual) {
        const lagMs = now.getTime() - Date.parse(ctx.scheduledFor);
        if (schedule.missedRunPolicy === "SKIP") {
          const { run } = this.options.repository.createRunIfNotExists({
            id: crypto.randomUUID(),
            scheduleId: schedule.id,
            idempotencyKey,
            scheduledFor: ctx.scheduledFor,
            status: "SKIPPED",
            attempt: 1,
            workId: null,
            leaseOwner: leaseHandle.ownerId,
            summary: `Missed run (${ctx.scheduledFor}) skipped per policy SKIP`,
            error: null,
            startedAt: nowIso,
            completedAt: nowIso,
          });
          this.advanceScheduleAfterTick(schedule, now, "SKIPPED", false);
          return run;
        }

        if (schedule.missedRunPolicy === "RUN_IF_RELEVANT" && lagMs > this.relevanceWindowMs) {
          const { run } = this.options.repository.createRunIfNotExists({
            id: crypto.randomUUID(),
            scheduleId: schedule.id,
            idempotencyKey,
            scheduledFor: ctx.scheduledFor,
            status: "SKIPPED",
            attempt: 1,
            workId: null,
            leaseOwner: leaseHandle.ownerId,
            summary: `Missed run (${ctx.scheduledFor}) exceeded relevance window (${Math.round(lagMs / 60_000)}m) and was skipped`,
            error: null,
            startedAt: nowIso,
            completedAt: nowIso,
          });
          this.advanceScheduleAfterTick(schedule, now, "SKIPPED", false);
          return run;
        }

        if (schedule.missedRunPolicy === "REQUIRE_APPROVAL") {
          const { run } = this.options.repository.createRunIfNotExists({
            id: crypto.randomUUID(),
            scheduleId: schedule.id,
            idempotencyKey,
            scheduledFor: ctx.scheduledFor,
            status: "WAITING_APPROVAL",
            attempt: 1,
            workId: null,
            leaseOwner: leaseHandle.ownerId,
            summary: `Missed run (${ctx.scheduledFor}) held for human confirmation per policy REQUIRE_APPROVAL`,
            error: null,
            startedAt: nowIso,
            completedAt: nowIso,
          });
          this.advanceScheduleAfterTick(schedule, now, "WAITING_APPROVAL", false);
          return run;
        }
        // RUN_ONCE (or RUN_IF_RELEVANT within window): execute once, then advance past now
      }

      // Synchronize Daemon global autonomy mode with per-schedule mode (most restrictive wins!)
      const daemonMode = this.daemonAutonomyModeProvider?.();
      const effectiveAutonomyMode = daemonMode
        ? mostRestrictiveAutonomyMode(daemonMode, schedule.autonomyMode)
        : schedule.autonomyMode;

      // Check AutonomyMode & Approval Policy:
      // actionCategory reflects the schedule's intended action; WORK_PLAN mutates works/plans and is
      // never permitted under effective OBSERVE mode (whether schedule or daemon is in OBSERVE).
      const actionCategory =
        schedule.jobKind === "WORK_PLAN"
          ? schedule.autonomyMode === "EXECUTE" || effectiveAutonomyMode === "OBSERVE"
            ? "EXECUTE_WORKSPACE_MUTATION"
            : "PREPARE_STUDY_OR_PLAN"
          : schedule.jobKind === "DAILY_BRIEFING"
            ? "GENERATE_INTERNAL_REPORT"
            : schedule.jobKind === "LEARNING_REVIEW"
              ? "PREPARE_STUDY_OR_PLAN"
              : "OBSERVE_RESEARCH";

      const gov = this.options.autonomyGovernance.evaluate(
        effectiveAutonomyMode,
        actionCategory,
        schedule.approvalPolicy,
      );

      if (!gov.allowed || (gov.requiresApproval && schedule.approvalPolicy === "ALWAYS_APPROVE")) {
        const { run } = this.options.repository.createRunIfNotExists({
          id: crypto.randomUUID(),
          scheduleId: schedule.id,
          idempotencyKey,
          scheduledFor: ctx.scheduledFor,
          status: gov.allowed ? "WAITING_APPROVAL" : "SKIPPED",
          attempt: 1,
          workId: null,
          leaseOwner: leaseHandle.ownerId,
          summary: gov.reason,
          error: null,
          startedAt: nowIso,
          completedAt: nowIso,
        });
        this.recordScheduleAudit({
          schedule,
          effectiveMode: effectiveAutonomyMode,
          status: "DENIED",
          summary: gov.reason,
          errorSummary: gov.reason,
        });
        this.advanceScheduleAfterTick(schedule, now, run.status, ctx.manual);
        return run;
      }

      // Idempotency check (never run the exact same scheduled slot twice)
      const created = this.options.repository.createRunIfNotExists({
        id: crypto.randomUUID(),
        scheduleId: schedule.id,
        idempotencyKey,
        scheduledFor: ctx.scheduledFor,
        status: "RUNNING",
        attempt: 1,
        workId: null,
        leaseOwner: leaseHandle.ownerId,
        summary: null,
        error: null,
        startedAt: nowIso,
        completedAt: null,
      });
      if (!created.created) {
        this.advanceScheduleAfterTick(schedule, now, created.run.status, ctx.manual);
        return created.run;
      }

      let currentRun = created.run;
      const releaseSlot = this.options.resourceManager.acquireJobSlot(now);
      const startedMs = Date.now();
      const maxAttempts = Math.max(1, schedule.maxRetries + 1);

      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const controller = new AbortController();
          this.activeControllers.set(currentRun.id, controller);
          const timeoutId = setTimeout(() => {
            controller.abort(
              new Error(`Schedule run exceeded timeout (${schedule.maxDurationMs}ms)`),
            );
          }, schedule.maxDurationMs);

          try {
            const result = await this.options.dispatcher({
              schedule: { ...schedule, autonomyMode: effectiveAutonomyMode },
              run: { ...currentRun, attempt },
              signal: controller.signal,
            });
            clearTimeout(timeoutId);
            this.activeControllers.delete(currentRun.id);

            const finalStatus = result.waitingApproval ? "WAITING_APPROVAL" : "COMPLETED";
            currentRun = this.options.repository.updateRun({
              ...currentRun,
              attempt,
              status: finalStatus,
              workId: result.workId ?? null,
              summary: redactText(result.summary),
              error: null,
              completedAt: new Date().toISOString(),
            });
            this.options.resourceManager.recordUsage({
              jobId: currentRun.id,
              workId: result.workId ?? null,
              providerId: schedule.allowedProviderId,
              category: "SCHEDULER",
              durationMs: Date.now() - startedMs,
            });
            this.recordScheduleAudit({
              schedule,
              effectiveMode: effectiveAutonomyMode,
              status: "COMPLETED",
              summary: redactText(result.summary),
            });
            this.advanceScheduleAfterTick(schedule, now, finalStatus, ctx.manual);
            return currentRun;
          } catch (err) {
            clearTimeout(timeoutId);
            this.activeControllers.delete(currentRun.id);

            const aborted = controller.signal.aborted;
            const errMsg = redactText(err instanceof Error ? err.message : String(err));
            const isCancelled = aborted && errMsg.toLowerCase().includes("cancelled");

            if (isCancelled || attempt >= maxAttempts) {
              const failStatus = isCancelled ? "CANCELLED" : "FAILED";
              currentRun = this.options.repository.updateRun({
                ...currentRun,
                attempt,
                status: failStatus,
                error: errMsg,
                completedAt: new Date().toISOString(),
              });
              this.options.resourceManager.recordUsage({
                jobId: currentRun.id,
                providerId: schedule.allowedProviderId,
                category: "SCHEDULER",
                durationMs: Date.now() - startedMs,
              });
              this.recordScheduleAudit({
                schedule,
                effectiveMode: effectiveAutonomyMode,
                status: "FAILED",
                summary: `Schedule run ${failStatus.toLowerCase()}`,
                errorSummary: errMsg,
              });
              this.advanceScheduleAfterTick(schedule, now, failStatus, ctx.manual);
              return currentRun;
            }

            // Controlled exponential backoff before retry
            const delayMs = this.retryBackoffBaseMs * 2 ** (attempt - 1);
            await new Promise((r) => setTimeout(r, delayMs));
            leaseHandle.renew();
          }
        }
        return currentRun;
      } finally {
        releaseSlot();
      }
    } catch (err) {
      const errMsg = redactText(err instanceof Error ? err.message : String(err));
      const { run } = this.options.repository.createRunIfNotExists({
        id: crypto.randomUUID(),
        scheduleId: schedule.id,
        idempotencyKey,
        scheduledFor: ctx.scheduledFor,
        status: "FAILED",
        attempt: 1,
        workId: null,
        leaseOwner: leaseHandle.ownerId,
        summary: null,
        error: errMsg,
        startedAt: nowIso,
        completedAt: new Date().toISOString(),
      });
      this.advanceScheduleAfterTick(schedule, now, "FAILED", ctx.manual);
      return run;
    } finally {
      leaseHandle.release();
    }
  }
}
