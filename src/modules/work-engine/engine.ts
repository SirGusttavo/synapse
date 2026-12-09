import crypto from "node:crypto";
import { ApprovalDeniedError, ValidationError, WorkError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  WorkEventRecord,
  WorkEventType,
  WorkItemRecord,
  WorkTaskAttemptRecord,
  WorkTaskError,
  WorkTaskRecord,
  WorkTaskResult,
} from "../../kernel/work-types.js";
import {
  type ISessionRepository,
  type IWorkRepository,
  TERMINAL_WORK_ITEM_STATUSES,
  TERMINAL_WORK_TASK_STATUSES,
  type WorkListFilter,
} from "../../storage/index.js";
import type { IContextBridge } from "../context-bridge/index.js";
import type { IMemoryStore } from "../memory-store/index.js";
import type { IPlanner } from "../planner/index.js";
import type { IProjectRegistry } from "../project-registry/index.js";
import { type IApprovalHandler, redactText, redactValue } from "../security/index.js";
import type { ApprovalCenter } from "./approval-center.js";
import {
  type ReconcileTaskDecision,
  type WorkRecoveryReport,
  WorkRecoveryService,
} from "./recovery.js";
import { buildWorkReport } from "./report-builder.js";
import type {
  CreateWorkInput,
  IWorkTaskExecutor,
  PlanWorkOptions,
  RunWorkOptions,
  WorkStatusSnapshot,
} from "./types.js";

export function computeWorkTaskApprovalPayloadDigest(
  work: Pick<WorkItemRecord, "id" | "projectId" | "objective">,
  task: Pick<
    WorkTaskRecord,
    "id" | "planTaskKey" | "title" | "description" | "hasSideEffects" | "assignedProvider"
  >,
): string {
  const canonical = JSON.stringify({
    workId: work.id,
    projectId: work.projectId,
    objective: work.objective,
    taskId: task.id,
    planTaskKey: task.planTaskKey,
    title: task.title,
    description: task.description,
    hasSideEffects: task.hasSideEffects,
    assignedProvider: task.assignedProvider ?? null,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface WorkEngineOptions {
  projectRegistry: IProjectRegistry;
  workRepository: IWorkRepository;
  sessionRepository?: ISessionRepository;
  planner: IPlanner;
  memoryStore: IMemoryStore;
  contextBridge: IContextBridge;
  taskExecutor: IWorkTaskExecutor;
  approvalHandler?: IApprovalHandler;
  approvalCenter?: ApprovalCenter;
  eventBus?: SynapseEventBus;
  availableCapabilities?: string[];
}

export interface ResumeWorkOptions extends RunWorkOptions {
  retryFailedTasks?: boolean;
}

export interface ResumeWorkResult {
  snapshot: WorkStatusSnapshot;
  recovery: WorkRecoveryReport | null;
}

export class WorkEngine {
  protected readonly projectRegistry: IProjectRegistry;
  protected readonly workRepository: IWorkRepository;
  protected readonly planner: IPlanner;
  protected readonly memoryStore: IMemoryStore;
  protected readonly contextBridge: IContextBridge;
  protected readonly taskExecutor: IWorkTaskExecutor;
  protected readonly approvalHandler?: IApprovalHandler;
  protected approvalCenter?: ApprovalCenter;
  protected readonly eventBus?: SynapseEventBus;
  protected readonly availableCapabilities: string[];
  protected readonly recoveryService: WorkRecoveryService;

  constructor(options: WorkEngineOptions) {
    this.projectRegistry = options.projectRegistry;
    this.workRepository = options.workRepository;
    this.planner = options.planner;
    this.memoryStore = options.memoryStore;
    this.contextBridge = options.contextBridge;
    this.taskExecutor = options.taskExecutor;
    this.approvalHandler = options.approvalHandler;
    this.approvalCenter = options.approvalCenter;
    this.eventBus = options.eventBus;
    this.availableCapabilities = options.availableCapabilities ?? [];
    this.recoveryService = new WorkRecoveryService({
      workRepository: options.workRepository,
      sessionRepository: options.sessionRepository,
      eventBus: options.eventBus,
    });
  }

  public setApprovalCenter(approvalCenter: ApprovalCenter): void {
    this.approvalCenter = approvalCenter;
  }

  protected recordEvent(params: {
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

  protected getWorkOrThrow(workId: string): WorkItemRecord {
    const work = this.workRepository.findWorkById(workId);
    if (!work) {
      throw new WorkError(`Work item '${workId}' not found`, { details: { workId } });
    }
    return work;
  }

  public createWork(input: CreateWorkInput): WorkItemRecord {
    const title = input.title?.trim() ?? "";
    const objective = input.objective?.trim() ?? "";
    if (!title) {
      throw new ValidationError("Work title must not be empty");
    }
    if (!objective) {
      throw new ValidationError("Work objective must not be empty");
    }

    // Verify project exists, is ACTIVE, and has a valid authorized workspace
    const workspace = this.projectRegistry.resolveAuthorizedWorkspace(input.projectId);
    const now = new Date().toISOString();
    const id = input.id ?? crypto.randomUUID();
    const actor = input.actor ?? "operator";

    const created = this.workRepository.createWork({
      id,
      projectId: workspace.project.id,
      title: redactText(title),
      objective: redactText(objective),
      description: redactText((input.description ?? "").trim()),
      status: "DRAFT",
      priority: input.priority ?? "MEDIUM",
      version: 1,
      plan: null,
      report: null,
      linkedSessionId: null,
      metadata: (redactValue(input.metadata ?? {}) ?? {}) as Record<string, unknown>,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
      lastActivityAt: now,
    });

    this.recordEvent({
      workId: created.id,
      projectId: created.projectId,
      eventType: "WORK_CREATED",
      actor,
      idempotencyKey: `work-created:${created.id}`,
      payload: { title: created.title, priority: created.priority },
    });

    this.memoryStore.record({
      projectId: created.projectId,
      workId: created.id,
      category: "ACTIVE_WORK",
      title: `Work created: ${created.title}`,
      content: `Objective: ${created.objective}`,
      origin: "USER_PROVIDED",
      sourceRef: `work:${created.id}`,
    });

    return created;
  }

  public async planWork(
    workId: string,
    options: PlanWorkOptions = {},
  ): Promise<{ work: WorkItemRecord; tasks: WorkTaskRecord[] }> {
    const actor = options.actor ?? "planner";
    const current = this.getWorkOrThrow(workId);
    const workspace = this.projectRegistry.resolveAuthorizedWorkspace(current.projectId);

    const planningWork = this.workRepository.transitionWorkStatus({
      workId: current.id,
      expectedStatus: "DRAFT",
      expectedVersion: current.version,
      nextStatus: "PLANNING",
    });

    this.recordEvent({
      workId: planningWork.id,
      projectId: planningWork.projectId,
      eventType: "PLANNING_STARTED",
      actor,
      idempotencyKey: `planning-started:${planningWork.id}:v${planningWork.version}`,
      payload: { strategyId: options.strategyId ?? "default" },
    });

    try {
      const contextInput = {
        projectId: workspace.project.id,
        workId: planningWork.id,
        query: `${planningWork.title} ${planningWork.objective}`,
        maxChars: options.maxContextChars,
      };
      const contextBundle = this.contextBridge.buildContextWithKnowledge
        ? await this.contextBridge.buildContextWithKnowledge(contextInput)
        : this.contextBridge.buildContext(contextInput);

      const validation = await this.planner.createPlan(
        {
          project: workspace.project,
          objective: planningWork.objective,
          description: planningWork.description,
          priority: planningWork.priority,
          contextSummary: contextBundle.systemInstruction,
          constraints: options.constraints ?? [],
          availableCapabilities: options.availableCapabilities ?? this.availableCapabilities,
        },
        { strategyId: options.strategyId },
      );

      const allImpossible =
        validation.plan.tasks.length > 0 &&
        validation.plan.tasks.every((t) => t.impossibleInEnvironment === true);

      const saved = this.workRepository.savePlanAndTasks({
        workId: planningWork.id,
        expectedVersion: planningWork.version,
        plan: validation.plan,
        nextStatus: allImpossible ? "BLOCKED" : "READY",
        tasks: validation.plan.tasks.map((task) => ({
          planTaskKey: task.key,
          title: redactText(task.title),
          description: redactText(task.description),
          priority: task.priority,
          sequence: task.sequence,
          dependencies: task.dependencies,
          requiresApproval: task.requiresApproval,
          hasSideEffects: task.hasSideEffects,
        })),
      });

      this.recordEvent({
        workId: saved.work.id,
        projectId: saved.work.projectId,
        eventType: "PLAN_APPROVED",
        actor,
        idempotencyKey: `plan-approved:${saved.work.id}:v${saved.work.version}`,
        payload: {
          strategy: validation.plan.strategy,
          taskCount: saved.tasks.length,
          independentTasks: validation.independentTaskKeys,
          riskCount: validation.plan.risks.length,
          impossibleCount: validation.plan.impossibleTasks.length,
        },
      });

      if (saved.work.status === "BLOCKED") {
        this.recordEvent({
          workId: saved.work.id,
          projectId: saved.work.projectId,
          eventType: "WORK_BLOCKED",
          actor,
          payload: { reason: "All planned tasks are impossible in the current environment" },
        });
      }

      return saved;
    } catch (error) {
      const latest = this.getWorkOrThrow(workId);
      if (latest.status === "PLANNING") {
        this.workRepository.transitionWorkStatus({
          workId: latest.id,
          expectedStatus: "PLANNING",
          expectedVersion: latest.version,
          nextStatus: "FAILED",
        });
      }
      this.recordEvent({
        workId: planningWork.id,
        projectId: planningWork.projectId,
        eventType: "PLAN_FAILED",
        actor,
        payload: { error: redactText(error instanceof Error ? error.message : String(error)) },
      });
      throw error;
    }
  }

  public approveTask(
    workId: string,
    taskId: string,
    actor = "human-owner",
    options?: { viaApprovalCenter?: boolean },
  ): WorkTaskRecord {
    const work = this.getWorkOrThrow(workId);
    const task = this.workRepository.findTaskById(taskId);
    if (!task || task.workId !== work.id) {
      throw new WorkError(`Task '${taskId}' not found in work '${workId}'`, {
        details: { workId, taskId },
      });
    }
    if (task.status !== "WAITING_APPROVAL") {
      throw new WorkError(`Task '${taskId}' is not waiting for approval (status: ${task.status})`, {
        details: { workId, taskId, status: task.status },
      });
    }

    if (this.approvalCenter && !options?.viaApprovalCenter) {
      const approvedRecord = this.approvalCenter
        .listApprovals({ workId: work.id, status: "APPROVED" })
        .find((a) => a.taskId === task.id);
      if (!approvedRecord) {
        throw new ApprovalDeniedError(
          `Direct WorkEngine.approveTask() bypass denied for task '${taskId}': resolve the pending request via ApprovalCenter.decide()`,
          { details: { workId, taskId } },
        );
      }
    }

    const { task: approvedTask } = this.workRepository.transitionTaskStatus({
      taskId: task.id,
      expectedStatus: "WAITING_APPROVAL",
      expectedVersion: task.version,
      nextStatus: "READY",
      error: null,
    });

    this.recordEvent({
      workId: work.id,
      projectId: work.projectId,
      taskId: approvedTask.id,
      eventType: "APPROVAL_GRANTED",
      actor,
      payload: { planTaskKey: approvedTask.planTaskKey },
    });

    // If work was BLOCKED and no other tasks remain waiting for approval, return work to READY
    const latestWork = this.getWorkOrThrow(workId);
    if (latestWork.status === "BLOCKED") {
      const allTasks = this.workRepository.listTasksByWork(workId);
      const stillBlocked = allTasks.some((t) => t.status === "WAITING_APPROVAL");
      if (!stillBlocked) {
        this.workRepository.transitionWorkStatus({
          workId: latestWork.id,
          expectedStatus: "BLOCKED",
          expectedVersion: latestWork.version,
          nextStatus: "READY",
        });
      }
    }

    return approvedTask;
  }

  public denyTask(
    workId: string,
    taskId: string,
    actor = "human-operator",
    reason = "Approval denied by human operator",
  ): WorkTaskRecord {
    const work = this.getWorkOrThrow(workId);
    const task = this.workRepository.findTaskById(taskId);
    if (!task || task.workId !== work.id) {
      throw new WorkError(`Task '${taskId}' not found in work '${workId}'`, {
        details: { workId, taskId },
      });
    }
    if (task.status !== "WAITING_APPROVAL") {
      throw new WorkError(`Task '${taskId}' is not waiting for approval (status: ${task.status})`, {
        details: { workId, taskId, status: task.status },
      });
    }

    const cleanReason = redactText(reason);
    const { task: deniedTask } = this.workRepository.transitionTaskStatus({
      taskId: task.id,
      expectedStatus: "WAITING_APPROVAL",
      expectedVersion: task.version,
      nextStatus: "FAILED",
      error: {
        code: "APPROVAL_DENIED",
        message: cleanReason,
        retryable: false,
        occurredAt: new Date().toISOString(),
      },
    });

    this.recordEvent({
      workId: work.id,
      projectId: work.projectId,
      taskId: deniedTask.id,
      eventType: "APPROVAL_DENIED",
      actor,
      payload: { planTaskKey: deniedTask.planTaskKey, reason: cleanReason },
    });

    return deniedTask;
  }

  public pauseWork(
    workId: string,
    actor = "operator",
    reason = "Paused by operator",
  ): WorkItemRecord {
    const current = this.getWorkOrThrow(workId);
    if (current.status === "PAUSED") {
      return current;
    }
    const paused = this.workRepository.transitionWorkStatus({
      workId: current.id,
      expectedStatus: current.status,
      expectedVersion: current.version,
      nextStatus: "PAUSED",
    });

    this.recordEvent({
      workId: paused.id,
      projectId: paused.projectId,
      eventType: "WORK_PAUSED",
      actor,
      payload: { reason: redactText(reason) },
    });

    return paused;
  }

  public cancelWork(
    workId: string,
    actor = "operator",
    reason = "Cancelled by operator",
  ): WorkItemRecord {
    const current = this.getWorkOrThrow(workId);
    if (current.status === "CANCELLED") {
      return current;
    }
    if (TERMINAL_WORK_ITEM_STATUSES.has(current.status)) {
      throw new WorkError(`Cannot cancel work '${workId}' in terminal state ${current.status}`, {
        details: { workId, status: current.status },
      });
    }

    const tasks = this.workRepository.listTasksByWork(workId);
    for (const task of tasks) {
      if (!TERMINAL_WORK_TASK_STATUSES.has(task.status)) {
        this.workRepository.transitionTaskStatus({
          taskId: task.id,
          expectedStatus: task.status,
          expectedVersion: task.version,
          nextStatus: "CANCELLED",
        });
        this.recordEvent({
          workId: current.id,
          projectId: current.projectId,
          taskId: task.id,
          eventType: "TASK_CANCELLED",
          actor,
          idempotencyKey: `task-cancelled:${task.id}`,
          payload: { planTaskKey: task.planTaskKey },
        });
      }
    }

    const updatedTasks = this.workRepository.listTasksByWork(workId);
    const cancelledDraft: WorkItemRecord = { ...current, status: "CANCELLED" };
    const report = buildWorkReport(cancelledDraft, updatedTasks);

    const cancelled = this.workRepository.transitionWorkStatus({
      workId: current.id,
      expectedStatus: current.status,
      expectedVersion: current.version,
      nextStatus: "CANCELLED",
      report,
    });

    this.recordEvent({
      workId: cancelled.id,
      projectId: cancelled.projectId,
      eventType: "WORK_CANCELLED",
      actor,
      idempotencyKey: `work-cancelled:${cancelled.id}`,
      payload: { reason: redactText(reason) },
    });

    return cancelled;
  }

  public async runWork(workId: string, options: RunWorkOptions = {}): Promise<WorkStatusSnapshot> {
    const actor = options.actor ?? "work-engine";
    const current = this.getWorkOrThrow(workId);

    if (current.status !== "READY" && current.status !== "PAUSED") {
      throw new WorkError(
        `Work '${workId}' must be READY or PAUSED to execute (current status: ${current.status})`,
        { details: { workId, status: current.status } },
      );
    }

    // Re-validate project workspace before execution
    const workspace = this.projectRegistry.resolveAuthorizedWorkspace(current.projectId);

    let work = this.workRepository.transitionWorkStatus({
      workId: current.id,
      expectedStatus: current.status,
      expectedVersion: current.version,
      nextStatus: "RUNNING",
    });

    this.recordEvent({
      workId: work.id,
      projectId: work.projectId,
      eventType: current.status === "PAUSED" ? "WORK_RESUMED" : "WORK_STARTED",
      actor,
      payload: { previousStatus: current.status, maxTasks: options.maxTasks ?? null },
    });

    let tasksExecutedThisRun = 0;
    const maxTasks = options.maxTasks ?? Number.POSITIVE_INFINITY;
    const approvedTaskIds = new Set<string>(
      this.workRepository
        .listEventsByWork(work.id, 1000)
        .filter((e) => e.eventType === "APPROVAL_GRANTED" && e.taskId !== null)
        .map((e) => e.taskId as string),
    );

    while (tasksExecutedThisRun < maxTasks) {
      // Refresh work state to respect external pause/cancel
      work = this.getWorkOrThrow(work.id);
      if (work.status !== "RUNNING") {
        break;
      }

      if (options.signal?.aborted) {
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: "PAUSED",
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          eventType: "WORK_PAUSED",
          actor,
          payload: { reason: "Execution aborted by signal" },
        });
        break;
      }

      const readyTasks = this.workRepository.listReadyTasks(work.id);
      if (readyTasks.length === 0) {
        break;
      }

      const nextTask = readyTasks[0];
      if (!nextTask) {
        break;
      }

      // Check plan impossibility guard
      const plannedSpec = work.plan?.tasks.find((t) => t.key === nextTask.planTaskKey);
      if (plannedSpec?.impossibleInEnvironment) {
        const errRecord: WorkTaskError = {
          code: "IMPOSSIBLE_IN_ENVIRONMENT",
          message:
            plannedSpec.impossibleReason ??
            "Task marked impossible in the current environment by Planner",
          retryable: false,
          occurredAt: new Date().toISOString(),
        };
        this.workRepository.transitionTaskStatus({
          taskId: nextTask.id,
          expectedStatus: "READY",
          expectedVersion: nextTask.version,
          nextStatus: "FAILED",
          error: errRecord,
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: nextTask.id,
          eventType: "TASK_FAILED",
          actor,
          payload: { planTaskKey: nextTask.planTaskKey, code: errRecord.code },
        });
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: "BLOCKED",
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: nextTask.id,
          eventType: "WORK_BLOCKED",
          actor,
          payload: { reason: errRecord.message },
        });
        break;
      }

      // Human approval gate for tasks requiring approval
      let taskToStart = nextTask;
      if (taskToStart.requiresApproval) {
        if (this.approvalCenter) {
          const payloadDigest = computeWorkTaskApprovalPayloadDigest(work, taskToStart);
          const approvedRecord = this.approvalCenter
            .listApprovals({ workId: work.id, status: "APPROVED" })
            .find((a) => a.taskId === taskToStart.id);

          if (approvedRecord) {
            try {
              this.approvalCenter.revalidateAndConsume({
                approvalId: approvedRecord.id,
                operation: approvedRecord.operation,
                affectedResources: approvedRecord.affectedResources,
                expectedImpact: approvedRecord.expectedImpact,
                reason: approvedRecord.reason,
                payloadDigest,
                consumedBy: actor,
              });
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : "Approval revalidation failed";
              work = this.workRepository.transitionWorkStatus({
                workId: work.id,
                expectedStatus: "RUNNING",
                expectedVersion: work.version,
                nextStatus: "BLOCKED",
              });
              this.recordEvent({
                workId: work.id,
                projectId: work.projectId,
                taskId: taskToStart.id,
                eventType: "WORK_BLOCKED",
                actor,
                payload: {
                  reason: redactText(reason),
                  approvalId: approvedRecord.id,
                  revalidationFailed: true,
                },
              });
              throw error;
            }
          } else {
            const { task: waitingTask } = this.workRepository.transitionTaskStatus({
              taskId: taskToStart.id,
              expectedStatus: "READY",
              expectedVersion: taskToStart.version,
              nextStatus: "WAITING_APPROVAL",
            });
            const approvalReason = plannedSpec?.approvalReason ?? "Task requires human approval";
            const approvalOp = `work.task:${waitingTask.planTaskKey}`;
            const expectedImpact = waitingTask.hasSideEffects
              ? "Controlled workspace task execution with side effects"
              : "Controlled workspace task execution";

            const existingPending = this.approvalCenter
              .listApprovals({ workId: work.id, status: "PENDING" })
              .find((a) => a.taskId === waitingTask.id);
            const approvalRequest =
              existingPending ??
              this.approvalCenter.requestApproval({
                workId: work.id,
                taskId: waitingTask.id,
                projectId: work.projectId,
                operation: approvalOp,
                affectedResources: [work.projectId],
                expectedImpact,
                reason: approvalReason,
                requestedBy: actor,
                payloadDigest,
              });

            this.recordEvent({
              workId: work.id,
              projectId: work.projectId,
              taskId: waitingTask.id,
              eventType: "APPROVAL_REQUESTED",
              actor,
              payload: {
                planTaskKey: waitingTask.planTaskKey,
                reason: approvalReason,
                approvalId: approvalRequest.id,
              },
            });

            if (this.approvalHandler && options.interactiveApproval !== false) {
              const decision = await this.approvalHandler.requestApproval({
                taskId: waitingTask.id,
                actor,
                toolName: approvalOp,
                category: "system",
                workingDirectory: workspace.canonicalRootPath,
                sanitizedInput: {
                  workId: work.id,
                  taskId: waitingTask.id,
                  title: waitingTask.title,
                  hasSideEffects: waitingTask.hasSideEffects,
                },
                permissionLevel: "HUMAN_APPROVAL",
                reasons: [approvalReason],
                detectedRisks: waitingTask.hasSideEffects
                  ? ["Task declared with external or workspace side effects"]
                  : [],
              });

              const approver = decision.approvedBy ?? "human-owner";
              if (decision.approved) {
                const decided = this.approvalCenter.decide({
                  approvalId: approvalRequest.id,
                  decision: "APPROVED",
                  decidedBy: approver,
                  note: decision.reason ?? "Approved interactively",
                });
                this.approvalCenter.revalidateAndConsume({
                  approvalId: decided.id,
                  operation: decided.operation,
                  affectedResources: decided.affectedResources,
                  expectedImpact: decided.expectedImpact,
                  reason: decided.reason,
                  payloadDigest,
                  consumedBy: actor,
                });
                taskToStart = this.workRepository.findTaskById(waitingTask.id) ?? waitingTask;
              } else {
                this.approvalCenter.decide({
                  approvalId: approvalRequest.id,
                  decision: "DENIED",
                  decidedBy: approver,
                  note: decision.reason ?? "Human approval denied",
                });
                work = this.workRepository.transitionWorkStatus({
                  workId: work.id,
                  expectedStatus: "RUNNING",
                  expectedVersion: work.version,
                  nextStatus: "BLOCKED",
                });
                this.recordEvent({
                  workId: work.id,
                  projectId: work.projectId,
                  taskId: waitingTask.id,
                  eventType: "WORK_BLOCKED",
                  actor: approver,
                  payload: { reason: decision.reason ?? "Approval denied" },
                });
                break;
              }
            } else {
              work = this.workRepository.transitionWorkStatus({
                workId: work.id,
                expectedStatus: "RUNNING",
                expectedVersion: work.version,
                nextStatus: "BLOCKED",
              });
              this.recordEvent({
                workId: work.id,
                projectId: work.projectId,
                taskId: waitingTask.id,
                eventType: "WORK_BLOCKED",
                actor,
                payload: {
                  reason: `Awaiting human approval for task '${waitingTask.planTaskKey}'`,
                  approvalId: approvalRequest.id,
                },
              });
              break;
            }
          }
        } else if (!approvedTaskIds.has(taskToStart.id)) {
          const { task: waitingTask } = this.workRepository.transitionTaskStatus({
            taskId: taskToStart.id,
            expectedStatus: "READY",
            expectedVersion: taskToStart.version,
            nextStatus: "WAITING_APPROVAL",
          });
          this.recordEvent({
            workId: work.id,
            projectId: work.projectId,
            taskId: waitingTask.id,
            eventType: "APPROVAL_REQUESTED",
            actor,
            payload: {
              planTaskKey: waitingTask.planTaskKey,
              reason: plannedSpec?.approvalReason ?? "Task requires human approval",
            },
          });

          if (this.approvalHandler && options.interactiveApproval !== false) {
            const decision = await this.approvalHandler.requestApproval({
              taskId: waitingTask.id,
              actor,
              toolName: `work.task:${waitingTask.planTaskKey}`,
              category: "system",
              workingDirectory: workspace.canonicalRootPath,
              sanitizedInput: {
                workId: work.id,
                taskId: waitingTask.id,
                title: waitingTask.title,
                hasSideEffects: waitingTask.hasSideEffects,
              },
              permissionLevel: "HUMAN_APPROVAL",
              reasons: [
                plannedSpec?.approvalReason ??
                  `Task '${waitingTask.title}' requires explicit human approval`,
              ],
              detectedRisks: waitingTask.hasSideEffects
                ? ["Task declared with external or workspace side effects"]
                : [],
            });

            const approver = decision.approvedBy ?? "human-owner";
            if (decision.approved) {
              approvedTaskIds.add(waitingTask.id);
              this.recordEvent({
                workId: work.id,
                projectId: work.projectId,
                taskId: waitingTask.id,
                eventType: "APPROVAL_GRANTED",
                actor: approver,
                payload: { planTaskKey: waitingTask.planTaskKey },
              });
              taskToStart = waitingTask;
            } else {
              this.denyTask(
                work.id,
                waitingTask.id,
                approver,
                decision.reason ?? "Human approval denied",
              );
              work = this.workRepository.transitionWorkStatus({
                workId: work.id,
                expectedStatus: "RUNNING",
                expectedVersion: work.version,
                nextStatus: "BLOCKED",
              });
              this.recordEvent({
                workId: work.id,
                projectId: work.projectId,
                taskId: waitingTask.id,
                eventType: "WORK_BLOCKED",
                actor: approver,
                payload: { reason: decision.reason ?? "Approval denied" },
              });
              break;
            }
          } else {
            // Deferred approval: block work until operator calls approveTask/denyTask
            work = this.workRepository.transitionWorkStatus({
              workId: work.id,
              expectedStatus: "RUNNING",
              expectedVersion: work.version,
              nextStatus: "BLOCKED",
            });
            this.recordEvent({
              workId: work.id,
              projectId: work.projectId,
              taskId: waitingTask.id,
              eventType: "WORK_BLOCKED",
              actor,
              payload: { reason: `Awaiting human approval for task '${waitingTask.planTaskKey}'` },
            });
            break;
          }
        }
      }

      const taskContextInput = {
        projectId: workspace.project.id,
        workId: work.id,
        taskId: taskToStart.id,
        query: `${taskToStart.title} ${taskToStart.description}`,
        maxChars: options.maxContextChars,
      };
      const contextBundle = this.contextBridge.buildContextWithKnowledge
        ? await this.contextBridge.buildContextWithKnowledge(taskContextInput)
        : this.contextBridge.buildContext(taskContextInput);

      const expectedStatus = taskToStart.status as "READY" | "WAITING_APPROVAL";
      const attemptKey = `attempt:${taskToStart.id}:${taskToStart.executionAttempts + 1}`;
      const { task: runningTask, attempt } = this.workRepository.startTaskAttempt({
        taskId: taskToStart.id,
        expectedStatus,
        expectedVersion: taskToStart.version,
        providerId: options.providerId ?? taskToStart.assignedProvider ?? null,
        idempotencyKey: attemptKey,
      });

      this.recordEvent({
        workId: work.id,
        projectId: work.projectId,
        taskId: runningTask.id,
        eventType: "TASK_STARTED",
        actor,
        idempotencyKey: `task-started:${attempt.id}`,
        payload: {
          planTaskKey: runningTask.planTaskKey,
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          contextChars: contextBundle.estimatedChars,
        },
      });

      const outcome = await this.taskExecutor.executeTask({
        project: workspace.project,
        work,
        task: runningTask,
        attempt,
        contextBundle,
        providerId: options.providerId,
        model: options.model,
        maxIterations: options.maxIterationsPerTask,
        signal: options.signal,
      });

      tasksExecutedThisRun += 1;

      if (outcome.status === "completed") {
        const resultRecord: WorkTaskResult = {
          summary: redactText(outcome.summary),
          outputText: outcome.outputText ? redactText(outcome.outputText) : undefined,
          data: outcome.data
            ? ((redactValue(outcome.data) ?? {}) as Record<string, unknown>)
            : undefined,
          sessionId: outcome.sessionId ?? null,
          providerId: outcome.providerId ?? null,
          toolCallsExecuted: outcome.toolCallsExecuted,
          completedAt: new Date().toISOString(),
        };

        this.workRepository.finishTaskAttempt({
          attemptId: attempt.id,
          status: "COMPLETED",
          sessionId: resultRecord.sessionId,
          result: resultRecord,
        });

        const { task: completedTask, promotedTasks } = this.workRepository.transitionTaskStatus({
          taskId: runningTask.id,
          expectedStatus: "RUNNING",
          expectedVersion: runningTask.version,
          nextStatus: "COMPLETED",
          assignedProvider: resultRecord.providerId ?? runningTask.assignedProvider,
          result: resultRecord,
          error: null,
        });

        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: completedTask.id,
          eventType: "TASK_COMPLETED",
          actor,
          idempotencyKey: `task-completed:${attempt.id}`,
          payload: {
            planTaskKey: completedTask.planTaskKey,
            attemptNumber: attempt.attemptNumber,
            promotedKeys: promotedTasks.map((t) => t.planTaskKey),
          },
        });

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

        // Persist task finding to project-scoped MemoryStore with honest origin
        this.memoryStore.record({
          projectId: work.projectId,
          workId: work.id,
          category: "CURRENT_STATE",
          title: `Task completed: ${completedTask.title}`,
          content: resultRecord.summary,
          origin: outcome.observedEvidence ? "OBSERVED" : "INFERRED",
          sourceRef: `work:${work.id}/task:${completedTask.planTaskKey}`,
        });
      } else if (outcome.status === "interrupted") {
        const errRecord: WorkTaskError = {
          code: "TASK_INTERRUPTED",
          message: redactText(outcome.reason),
          retryable: !outcome.hasUncertainSideEffects,
          reconciliationRequired: outcome.hasUncertainSideEffects,
          occurredAt: new Date().toISOString(),
        };

        this.workRepository.finishTaskAttempt({
          attemptId: attempt.id,
          status: "INTERRUPTED",
          sessionId: outcome.sessionId ?? null,
          error: errRecord,
        });

        const nextTaskStatus = outcome.hasUncertainSideEffects ? "WAITING_APPROVAL" : "READY";
        this.workRepository.transitionTaskStatus({
          taskId: runningTask.id,
          expectedStatus: "RUNNING",
          expectedVersion: runningTask.version,
          nextStatus: nextTaskStatus,
          error: errRecord,
        });

        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: runningTask.id,
          eventType: "TASK_INTERRUPTED",
          actor,
          idempotencyKey: `task-interrupted:${attempt.id}`,
          payload: {
            planTaskKey: runningTask.planTaskKey,
            hasUncertainSideEffects: outcome.hasUncertainSideEffects,
            nextTaskStatus,
          },
        });

        const nextWorkStatus = outcome.hasUncertainSideEffects ? "BLOCKED" : "PAUSED";
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: nextWorkStatus,
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: runningTask.id,
          eventType: nextWorkStatus === "BLOCKED" ? "WORK_BLOCKED" : "WORK_PAUSED",
          actor,
          payload: { reason: errRecord.message },
        });
        break;
      } else {
        // Provider failure or execution failure: NEVER mark task completed!
        const errRecord: WorkTaskError = {
          code: outcome.code,
          message: redactText(outcome.message),
          retryable: outcome.retryable,
          reconciliationRequired: outcome.reconciliationRequired ?? false,
          details: outcome.details
            ? ((redactValue(outcome.details) ?? {}) as Record<string, unknown>)
            : undefined,
          occurredAt: new Date().toISOString(),
        };

        this.workRepository.finishTaskAttempt({
          attemptId: attempt.id,
          status: "FAILED",
          sessionId: outcome.sessionId ?? null,
          error: errRecord,
        });

        const nextTaskStatus = errRecord.reconciliationRequired ? "WAITING_APPROVAL" : "FAILED";
        this.workRepository.transitionTaskStatus({
          taskId: runningTask.id,
          expectedStatus: "RUNNING",
          expectedVersion: runningTask.version,
          nextStatus: nextTaskStatus,
          assignedProvider: outcome.providerId ?? runningTask.assignedProvider,
          error: errRecord,
        });

        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: runningTask.id,
          eventType: "TASK_FAILED",
          actor,
          idempotencyKey: `task-failed:${attempt.id}`,
          payload: {
            planTaskKey: runningTask.planTaskKey,
            code: errRecord.code,
            retryable: errRecord.retryable,
            reconciliationRequired: errRecord.reconciliationRequired,
          },
        });

        const nextWorkStatus = errRecord.reconciliationRequired
          ? "BLOCKED"
          : errRecord.retryable
            ? "PAUSED"
            : "FAILED";
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: nextWorkStatus,
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          taskId: runningTask.id,
          eventType:
            nextWorkStatus === "BLOCKED"
              ? "WORK_BLOCKED"
              : nextWorkStatus === "PAUSED"
                ? "WORK_PAUSED"
                : "WORK_FAILED",
          actor,
          payload: { reason: `${errRecord.code}: ${errRecord.message}` },
        });
        break;
      }
    }

    // Final verification & transition if still RUNNING
    work = this.getWorkOrThrow(work.id);
    const allTasks = this.workRepository.listTasksByWork(work.id);

    if (work.status === "RUNNING") {
      const allDone =
        allTasks.length > 0 &&
        allTasks.every((t) => t.status === "COMPLETED" || t.status === "SKIPPED");
      const hasReadyOrPending = allTasks.some(
        (t) => t.status === "READY" || t.status === "PENDING",
      );
      const hasWaiting = allTasks.some((t) => t.status === "WAITING_APPROVAL");
      const hasFailed = allTasks.some((t) => t.status === "FAILED");

      if (allDone) {
        const completedDraft: WorkItemRecord = { ...work, status: "COMPLETED" };
        const report = buildWorkReport(completedDraft, allTasks);
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: "COMPLETED",
          report,
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          eventType: "WORK_COMPLETED",
          actor,
          idempotencyKey: `work-completed:${work.id}`,
          payload: {
            completedTasks: report.completedTasks,
            totalTasks: report.totalTasks,
          },
        });
        this.memoryStore.record({
          projectId: work.projectId,
          workId: work.id,
          category: "COMPLETED_WORK",
          title: `Work completed: ${work.title}`,
          content: report.summary,
          origin: "OBSERVED",
          sourceRef: `work:${work.id}:report`,
        });
      } else if (hasWaiting) {
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: "BLOCKED",
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          eventType: "WORK_BLOCKED",
          actor,
          payload: { reason: "Work has tasks waiting for approval or reconciliation" },
        });
      } else if (hasReadyOrPending) {
        // maxTasks limit reached with remaining executable tasks
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: "PAUSED",
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          eventType: "WORK_PAUSED",
          actor,
          payload: { reason: "Batch task limit reached; work ready to resume" },
        });
      } else if (hasFailed) {
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "RUNNING",
          expectedVersion: work.version,
          nextStatus: "FAILED",
        });
        this.recordEvent({
          workId: work.id,
          projectId: work.projectId,
          eventType: "WORK_FAILED",
          actor,
          payload: { reason: "No remaining ready tasks due to failed dependencies" },
        });
      }
    }

    return this.getWorkStatus(work.id);
  }

  public recoverWork(workId: string, actor = "recovery-service"): WorkRecoveryReport {
    return this.recoveryService.recoverWork(workId, actor);
  }

  public recoverActiveWorks(actor = "recovery-service"): WorkRecoveryReport[] {
    return this.recoveryService.recoverAllActiveWorks(actor);
  }

  public reconcileTask(
    workId: string,
    taskId: string,
    decision: ReconcileTaskDecision,
    actor = "human-operator",
    note = "",
  ): WorkTaskRecord {
    return this.recoveryService.reconcileTask(workId, taskId, decision, actor, note);
  }

  public async resumeWork(
    workId: string,
    options: ResumeWorkOptions = {},
  ): Promise<ResumeWorkResult> {
    const actor = options.actor ?? "work-engine";
    let work = this.getWorkOrThrow(workId);

    if (TERMINAL_WORK_ITEM_STATUSES.has(work.status)) {
      throw new WorkError(`Cannot resume work '${workId}' in terminal state ${work.status}`, {
        details: { workId, status: work.status },
      });
    }

    const tasksBefore = this.workRepository.listTasksByWork(workId);
    const hasRunningTasks = tasksBefore.some((t) => t.status === "RUNNING");
    const hasRunningAttempts = this.workRepository.listRunningAttemptsByWork(workId).length > 0;

    let recovery: WorkRecoveryReport | null = null;
    if (
      work.status === "RUNNING" ||
      work.status === "PLANNING" ||
      hasRunningTasks ||
      hasRunningAttempts
    ) {
      recovery = this.recoveryService.recoverWork(workId, actor);
      work = this.getWorkOrThrow(workId);
    }

    // Never auto-execute if work is BLOCKED awaiting human reconciliation or approval
    if (work.status === "BLOCKED") {
      return {
        snapshot: this.getWorkStatus(work.id),
        recovery,
      };
    }

    if (options.retryFailedTasks) {
      this.recoveryService.requeueRetryableFailedTasks(work.id, actor);
      work = this.getWorkOrThrow(work.id);
      if (work.status === "FAILED") {
        work = this.workRepository.transitionWorkStatus({
          workId: work.id,
          expectedStatus: "FAILED",
          expectedVersion: work.version,
          nextStatus: "READY",
        });
      }
    }

    if (work.status !== "READY" && work.status !== "PAUSED") {
      return {
        snapshot: this.getWorkStatus(work.id),
        recovery,
      };
    }

    const snapshot = await this.runWork(work.id, options);
    return { snapshot, recovery };
  }

  public getWorkStatus(workId: string): WorkStatusSnapshot {
    const work = this.getWorkOrThrow(workId);
    const tasks = this.workRepository.listTasksByWork(workId);
    const events = this.workRepository.listEventsByWork(workId);
    const attemptsByTaskId: Record<string, WorkTaskAttemptRecord[]> = {};
    for (const task of tasks) {
      attemptsByTaskId[task.id] = this.workRepository.listTaskAttempts(task.id);
    }
    const report = work.report ?? buildWorkReport(work, tasks);
    return {
      work,
      tasks,
      events,
      attemptsByTaskId,
      report,
    };
  }

  public listWorks(filter?: WorkListFilter): WorkItemRecord[] {
    return this.workRepository.listWorks(filter);
  }

  public getWorkHistory(workId: string, limit = 200): WorkEventRecord[] {
    this.getWorkOrThrow(workId);
    return this.workRepository.listEventsByWork(workId, limit);
  }
}
