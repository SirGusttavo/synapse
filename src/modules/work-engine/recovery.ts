import crypto from "node:crypto";
import { WorkError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  WorkEventRecord,
  WorkEventType,
  WorkItemStatus,
  WorkTaskError,
  WorkTaskRecord,
} from "../../kernel/work-types.js";
import type { ISessionRepository, IWorkRepository } from "../../storage/index.js";
import { redactText, redactValue } from "../security/index.js";

export type RecoveredTaskAction =
  | "requeued_ready"
  | "blocked_reconciliation"
  | "kept_completed"
  | "retry_from_failed";

export interface RecoveredTaskEntry {
  taskId: string;
  planTaskKey: string;
  action: RecoveredTaskAction;
  reason: string;
}

export interface WorkRecoveryReport {
  workId: string;
  previousWorkStatus: WorkItemStatus;
  newWorkStatus: WorkItemStatus;
  recoveredTasks: RecoveredTaskEntry[];
  interruptedAttemptsClosed: number;
  indeterminateToolCallsMarked: number;
  requiresHumanIntervention: boolean;
}

export type ReconcileTaskDecision = "retry" | "skip" | "fail" | "cancel";

export interface WorkRecoveryServiceOptions {
  workRepository: IWorkRepository;
  sessionRepository?: ISessionRepository;
  eventBus?: SynapseEventBus;
}

/**
 * Reconciles interrupted works, tasks, attempts, and agent tool calls after a process
 * crash or unexpected interruption.
 *
 * Safety invariant:
 * Never confuse state recovery with blind automatic replay.
 * Any interrupted task with side effects (`hasSideEffects === true`) or linked
 * `INDETERMINATE` agent tool calls is transitioned to `WAITING_APPROVAL` and blocks
 * the work (`BLOCKED`) until a human operator explicitly reconciles it.
 */
export class WorkRecoveryService {
  private readonly workRepository: IWorkRepository;
  private readonly sessionRepository?: ISessionRepository;
  private readonly eventBus?: SynapseEventBus;

  constructor(options: WorkRecoveryServiceOptions) {
    this.workRepository = options.workRepository;
    this.sessionRepository = options.sessionRepository;
    this.eventBus = options.eventBus;
  }

  private recordEvent(params: {
    workId: string;
    projectId: string;
    taskId?: string | null;
    eventType: WorkEventType;
    actor: string;
    idempotencyKey?: string | null;
    payload?: Record<string, unknown>;
  }): WorkEventRecord {
    const sanitizedPayload = (redactValue(params.payload ?? {}) ?? {}) as Record<string, unknown>;
    const result = this.workRepository.appendEvent({
      id: crypto.randomUUID(),
      workId: params.workId,
      taskId: params.taskId ?? null,
      projectId: params.projectId,
      eventType: params.eventType,
      actor: params.actor,
      idempotencyKey: params.idempotencyKey ?? null,
      payload: sanitizedPayload,
      createdAt: new Date().toISOString(),
    });
    if (result.inserted) {
      this.eventBus?.emit("work:event", result.event);
    }
    return result.event;
  }

  public recoverWork(workId: string, actor = "recovery-service"): WorkRecoveryReport {
    const work = this.workRepository.findWorkById(workId);
    if (!work) {
      throw new WorkError(`Work item '${workId}' not found`, { details: { workId } });
    }

    const previousWorkStatus = work.status;
    const recoveredTasks: RecoveredTaskEntry[] = [];
    let interruptedAttemptsClosed = 0;
    let indeterminateToolCallsMarked = 0;
    let requiresHumanIntervention = false;

    const tasks = this.workRepository.listTasksByWork(work.id);

    // 1. Handle work interrupted during PLANNING with no persisted task graph
    if (work.status === "PLANNING" && tasks.length === 0) {
      const failedWork = this.workRepository.transitionWorkStatus({
        workId: work.id,
        expectedStatus: "PLANNING",
        expectedVersion: work.version,
        nextStatus: "FAILED",
      });
      this.recordEvent({
        workId: failedWork.id,
        projectId: failedWork.projectId,
        eventType: "PLAN_FAILED",
        actor,
        idempotencyKey: `recover-planning:${failedWork.id}:v${failedWork.version}`,
        payload: { reason: "Interrupted while planning before tasks were persisted" },
      });
      return {
        workId: failedWork.id,
        previousWorkStatus,
        newWorkStatus: failedWork.status,
        recoveredTasks,
        interruptedAttemptsClosed: 0,
        indeterminateToolCallsMarked: 0,
        requiresHumanIntervention: false,
      };
    }

    // 2. Close any lingering RUNNING attempts and reconcile linked agent tool calls
    const runningAttempts = this.workRepository.listRunningAttemptsByWork(work.id);
    const indeterminateTaskIds = new Set<string>();

    for (const attempt of runningAttempts) {
      if (attempt.sessionId && this.sessionRepository) {
        const marked = this.sessionRepository.markInProgressToolCallsIndeterminate(
          attempt.sessionId,
        );
        indeterminateToolCallsMarked += marked;
        if (marked > 0) {
          indeterminateTaskIds.add(attempt.taskId);
        }
      }

      this.workRepository.finishTaskAttempt({
        attemptId: attempt.id,
        status: "INTERRUPTED",
        error: {
          code: "PROCESS_INTERRUPTED",
          message: "Attempt left RUNNING after process interruption; closed during recovery.",
          retryable: false,
          occurredAt: new Date().toISOString(),
        },
      });
      interruptedAttemptsClosed += 1;
    }

    // 3. Reconcile tasks: preserve COMPLETED tasks, safely handle RUNNING tasks
    for (const task of tasks) {
      if (task.status === "COMPLETED") {
        recoveredTasks.push({
          taskId: task.id,
          planTaskKey: task.planTaskKey,
          action: "kept_completed",
          reason: "Previously completed task preserved without replay.",
        });
        continue;
      }

      if (task.status === "WAITING_APPROVAL") {
        requiresHumanIntervention = true;
        continue;
      }

      if (task.status !== "RUNNING") {
        continue;
      }

      const uncertainSideEffects = task.hasSideEffects || indeterminateTaskIds.has(task.id);
      if (uncertainSideEffects) {
        requiresHumanIntervention = true;
        const errRecord: WorkTaskError = {
          code: "INTERRUPTED_RECONCILIATION_REQUIRED",
          message:
            "Task with side effects or indeterminate tool calls was interrupted while RUNNING. Automatic replay is blocked until human reconciliation.",
          retryable: false,
          reconciliationRequired: true,
          details: {
            hasSideEffects: task.hasSideEffects,
            hadIndeterminateToolCalls: indeterminateTaskIds.has(task.id),
            lastAttemptId: task.lastAttemptId,
          },
          occurredAt: new Date().toISOString(),
        };

        this.workRepository.transitionTaskStatus({
          taskId: task.id,
          expectedStatus: "RUNNING",
          expectedVersion: task.version,
          nextStatus: "WAITING_APPROVAL",
          error: errRecord,
        });

        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: task.id,
          eventType: "TASK_INTERRUPTED",
          actor,
          idempotencyKey: `recover-task:${task.id}:a${task.executionAttempts}`,
          payload: {
            planTaskKey: task.planTaskKey,
            action: "blocked_reconciliation",
            hasSideEffects: task.hasSideEffects,
          },
        });

        recoveredTasks.push({
          taskId: task.id,
          planTaskKey: task.planTaskKey,
          action: "blocked_reconciliation",
          reason: errRecord.message,
        });
      } else {
        const errRecord: WorkTaskError = {
          code: "INTERRUPTED_SAFE_REQUEUE",
          message:
            "Read-only task interrupted while RUNNING with no indeterminate tool calls; safely returned to READY.",
          retryable: true,
          reconciliationRequired: false,
          occurredAt: new Date().toISOString(),
        };

        this.workRepository.transitionTaskStatus({
          taskId: task.id,
          expectedStatus: "RUNNING",
          expectedVersion: task.version,
          nextStatus: "READY",
          error: errRecord,
        });

        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: task.id,
          eventType: "TASK_INTERRUPTED",
          actor,
          idempotencyKey: `recover-task:${task.id}:a${task.executionAttempts}`,
          payload: {
            planTaskKey: task.planTaskKey,
            action: "requeued_ready",
            hasSideEffects: false,
          },
        });

        recoveredTasks.push({
          taskId: task.id,
          planTaskKey: task.planTaskKey,
          action: "requeued_ready",
          reason: errRecord.message,
        });
      }
    }

    // 4. Transition RUNNING work to BLOCKED (if intervention required) or PAUSED (ready to resume)
    let latestWork = this.workRepository.findWorkById(work.id) ?? work;
    if (latestWork.status === "RUNNING") {
      const nextStatus: WorkItemStatus = requiresHumanIntervention ? "BLOCKED" : "PAUSED";
      latestWork = this.workRepository.transitionWorkStatus({
        workId: latestWork.id,
        expectedStatus: "RUNNING",
        expectedVersion: latestWork.version,
        nextStatus,
      });

      this.recordEvent({
        workId: latestWork.id,
        projectId: latestWork.projectId,
        eventType: nextStatus === "BLOCKED" ? "WORK_BLOCKED" : "WORK_PAUSED",
        actor,
        idempotencyKey: `recover-work:${latestWork.id}:v${latestWork.version}`,
        payload: {
          reason:
            nextStatus === "BLOCKED"
              ? "Interrupted task requires human reconciliation before resuming"
              : "Recovered after unexpected interruption; work is paused and safe to resume",
        },
      });
    }

    return {
      workId: latestWork.id,
      previousWorkStatus,
      newWorkStatus: latestWork.status,
      recoveredTasks,
      interruptedAttemptsClosed,
      indeterminateToolCallsMarked,
      requiresHumanIntervention,
    };
  }

  public recoverAllActiveWorks(actor = "recovery-service"): WorkRecoveryReport[] {
    const activeWorks = this.workRepository.listActiveWorks();
    const reports: WorkRecoveryReport[] = [];
    for (const work of activeWorks) {
      const hasRunningTask = this.workRepository
        .listTasksByWork(work.id)
        .some((t) => t.status === "RUNNING");
      const hasRunningAttempt = this.workRepository.listRunningAttemptsByWork(work.id).length > 0;
      if (
        work.status === "RUNNING" ||
        work.status === "PLANNING" ||
        hasRunningTask ||
        hasRunningAttempt
      ) {
        reports.push(this.recoverWork(work.id, actor));
      }
    }
    return reports;
  }

  public reconcileTask(
    workId: string,
    taskId: string,
    decision: ReconcileTaskDecision,
    actor = "human-operator",
    note = "",
  ): WorkTaskRecord {
    const work = this.workRepository.findWorkById(workId);
    if (!work) {
      throw new WorkError(`Work item '${workId}' not found`, { details: { workId } });
    }
    const task = this.workRepository.findTaskById(taskId);
    if (!task || task.workId !== work.id) {
      throw new WorkError(`Task '${taskId}' not found in work '${workId}'`, {
        details: { workId, taskId },
      });
    }
    if (task.status !== "WAITING_APPROVAL" && task.status !== "FAILED") {
      throw new WorkError(
        `Task '${taskId}' cannot be reconciled from status '${task.status}' (expected WAITING_APPROVAL or FAILED)`,
        { details: { workId, taskId, status: task.status } },
      );
    }

    const nextStatusMap: Record<
      ReconcileTaskDecision,
      "READY" | "SKIPPED" | "FAILED" | "CANCELLED"
    > = {
      retry: "READY",
      skip: "SKIPPED",
      fail: "FAILED",
      cancel: "CANCELLED",
    };
    const nextStatus = nextStatusMap[decision];
    const cleanNote = redactText(note.trim());

    const { task: reconciledTask, promotedTasks } = this.workRepository.transitionTaskStatus({
      taskId: task.id,
      expectedStatus: task.status,
      expectedVersion: task.version,
      nextStatus,
      error:
        decision === "retry" || decision === "skip"
          ? null
          : {
              code: "RECONCILED_TERMINATED",
              message: cleanNote || `Reconciled as ${nextStatus} by ${actor}`,
              retryable: false,
              reconciliationRequired: false,
              occurredAt: new Date().toISOString(),
            },
    });

    this.recordEvent({
      workId: work.id,
      projectId: work.projectId,
      taskId: reconciledTask.id,
      eventType: "TASK_RECONCILED",
      actor,
      payload: {
        planTaskKey: reconciledTask.planTaskKey,
        decision,
        nextStatus,
        note: cleanNote,
        promotedKeys: promotedTasks.map((t) => t.planTaskKey),
      },
    });

    if (decision === "retry" && task.requiresApproval) {
      this.recordEvent({
        workId: work.id,
        projectId: work.projectId,
        taskId: reconciledTask.id,
        eventType: "APPROVAL_GRANTED",
        actor,
        payload: {
          planTaskKey: reconciledTask.planTaskKey,
          source: "reconciliation",
        },
      });
    }

    for (const promoted of promotedTasks) {
      this.recordEvent({
        workId: work.id,
        projectId: work.projectId,
        taskId: promoted.id,
        eventType: "TASK_READY",
        actor,
        payload: { planTaskKey: promoted.planTaskKey },
      });
    }

    // Unblock work if no WAITING_APPROVAL tasks remain
    const latestWork = this.workRepository.findWorkById(work.id);
    if (latestWork && (latestWork.status === "BLOCKED" || latestWork.status === "FAILED")) {
      const remaining = this.workRepository.listTasksByWork(work.id);
      const stillWaiting = remaining.some((t) => t.status === "WAITING_APPROVAL");
      if (!stillWaiting) {
        this.workRepository.transitionWorkStatus({
          workId: latestWork.id,
          expectedStatus: latestWork.status,
          expectedVersion: latestWork.version,
          nextStatus: "READY",
        });
      }
    }

    return reconciledTask;
  }

  public requeueRetryableFailedTasks(workId: string, actor = "recovery-service"): WorkTaskRecord[] {
    const work = this.workRepository.findWorkById(workId);
    if (!work) {
      throw new WorkError(`Work item '${workId}' not found`, { details: { workId } });
    }
    const tasks = this.workRepository.listTasksByWork(workId);
    const requeued: WorkTaskRecord[] = [];

    for (const task of tasks) {
      if (
        task.status === "FAILED" &&
        task.error?.retryable === true &&
        task.error.reconciliationRequired !== true
      ) {
        const { task: readyTask } = this.workRepository.transitionTaskStatus({
          taskId: task.id,
          expectedStatus: "FAILED",
          expectedVersion: task.version,
          nextStatus: "READY",
          error: null,
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: readyTask.id,
          eventType: "TASK_READY",
          actor,
          payload: {
            planTaskKey: readyTask.planTaskKey,
            reason: "Retryable failed task requeued for controlled resume",
          },
        });
        requeued.push(readyTask);
      }
    }

    return requeued;
  }
}
