import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { StorageError, WorkError } from "../../kernel/errors.js";
import type {
  WorkEventRecord,
  WorkItemRecord,
  WorkItemStatus,
  WorkPlan,
  WorkPriority,
  WorkReport,
  WorkTaskAttemptRecord,
  WorkTaskAttemptStatus,
  WorkTaskError,
  WorkTaskRecord,
  WorkTaskResult,
  WorkTaskStatus,
} from "../../kernel/work-types.js";
import { isSqliteBusyError } from "../database.js";
import {
  assertValidWorkItemTransition,
  assertValidWorkTaskTransition,
  SATISFIED_DEPENDENCY_STATUSES,
} from "./work-state-machine.js";

export interface WorkListFilter {
  projectId?: string;
  status?: WorkItemStatus;
  limit?: number;
}

export interface TransitionWorkStatusInput {
  workId: string;
  expectedStatus: WorkItemStatus;
  expectedVersion: number;
  nextStatus: WorkItemStatus;
  now?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  linkedSessionId?: string | null;
  report?: WorkReport | null;
  metadata?: Record<string, unknown>;
}

export interface SavePlanAndTasksInput {
  workId: string;
  expectedVersion: number;
  plan: WorkPlan;
  tasks: Array<{
    id?: string;
    planTaskKey: string;
    title: string;
    description: string;
    priority: WorkPriority;
    sequence: number;
    dependencies: string[];
    requiresApproval: boolean;
    hasSideEffects: boolean;
    assignedProvider?: string | null;
  }>;
  nextStatus?: "READY" | "BLOCKED";
  now?: string;
}

export interface TransitionTaskStatusInput {
  taskId: string;
  expectedStatus: WorkTaskStatus;
  expectedVersion: number;
  nextStatus: WorkTaskStatus;
  now?: string;
  assignedProvider?: string | null;
  result?: WorkTaskResult | null;
  error?: WorkTaskError | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface StartTaskAttemptInput {
  taskId: string;
  expectedStatus: "READY" | "WAITING_APPROVAL";
  expectedVersion: number;
  providerId: string | null;
  sessionId?: string | null;
  idempotencyKey: string;
  now?: string;
}

export interface StartTaskAttemptOutcome {
  task: WorkTaskRecord;
  attempt: WorkTaskAttemptRecord;
  created: boolean;
}

export interface FinishTaskAttemptInput {
  attemptId: string;
  status: Exclude<WorkTaskAttemptStatus, "RUNNING">;
  sessionId?: string | null;
  result?: WorkTaskResult | null;
  error?: WorkTaskError | null;
  completedAt?: string;
}

export interface AppendWorkEventResult {
  event: WorkEventRecord;
  inserted: boolean;
}

export interface IWorkRepository {
  createWork(work: WorkItemRecord): WorkItemRecord;
  findWorkById(workId: string): WorkItemRecord | null;
  listWorks(filter?: WorkListFilter): WorkItemRecord[];
  listActiveWorks(): WorkItemRecord[];
  transitionWorkStatus(input: TransitionWorkStatusInput): WorkItemRecord;
  savePlanAndTasks(input: SavePlanAndTasksInput): {
    work: WorkItemRecord;
    tasks: WorkTaskRecord[];
  };
  findTaskById(taskId: string): WorkTaskRecord | null;
  listTasksByWork(workId: string): WorkTaskRecord[];
  listReadyTasks(workId: string): WorkTaskRecord[];
  transitionTaskStatus(input: TransitionTaskStatusInput): {
    task: WorkTaskRecord;
    promotedTasks: WorkTaskRecord[];
  };
  startTaskAttempt(input: StartTaskAttemptInput): StartTaskAttemptOutcome;
  finishTaskAttempt(input: FinishTaskAttemptInput): WorkTaskAttemptRecord;
  listTaskAttempts(taskId: string): WorkTaskAttemptRecord[];
  listRunningAttemptsByWork(workId: string): WorkTaskAttemptRecord[];
  appendEvent(event: WorkEventRecord): AppendWorkEventResult;
  listEventsByWork(workId: string, limit?: number): WorkEventRecord[];
}

interface WorkItemRow {
  id: string;
  project_id: string;
  title: string;
  objective: string;
  description: string;
  status: string;
  priority: string;
  version: number;
  plan_json: string | null;
  report_json: string | null;
  linked_session_id: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  last_activity_at: string;
}

interface WorkTaskRow {
  id: string;
  work_id: string;
  plan_task_key: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  sequence: number;
  dependencies_json: string;
  requires_approval: number;
  has_side_effects: number;
  assigned_provider: string | null;
  execution_attempts: number;
  last_attempt_id: string | null;
  result_json: string | null;
  error_json: string | null;
  version: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

interface WorkTaskAttemptRow {
  id: string;
  task_id: string;
  work_id: string;
  attempt_number: number;
  provider_id: string | null;
  session_id: string | null;
  status: string;
  idempotency_key: string;
  result_json: string | null;
  error_json: string | null;
  started_at: string;
  completed_at: string | null;
}

interface WorkEventRow {
  id: string;
  work_id: string;
  task_id: string | null;
  project_id: string;
  event_type: string;
  actor: string;
  idempotency_key: string | null;
  payload_json: string;
  created_at: string;
}

function parseJsonOrNull<T>(raw: string | null): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapWorkItemRow(row: WorkItemRow): WorkItemRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    objective: row.objective,
    description: row.description,
    status: row.status as WorkItemStatus,
    priority: row.priority as WorkPriority,
    version: row.version,
    plan: parseJsonOrNull<WorkPlan>(row.plan_json),
    report: parseJsonOrNull<WorkReport>(row.report_json),
    linkedSessionId: row.linked_session_id,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    lastActivityAt: row.last_activity_at,
  };
}

function mapWorkTaskRow(row: WorkTaskRow): WorkTaskRecord {
  return {
    id: row.id,
    workId: row.work_id,
    planTaskKey: row.plan_task_key,
    title: row.title,
    description: row.description,
    status: row.status as WorkTaskStatus,
    priority: row.priority as WorkPriority,
    sequence: row.sequence,
    dependencies: parseStringArray(row.dependencies_json),
    requiresApproval: row.requires_approval === 1,
    hasSideEffects: row.has_side_effects === 1,
    assignedProvider: row.assigned_provider,
    executionAttempts: row.execution_attempts,
    lastAttemptId: row.last_attempt_id,
    result: parseJsonOrNull<WorkTaskResult>(row.result_json),
    error: parseJsonOrNull<WorkTaskError>(row.error_json),
    version: row.version,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

function mapAttemptRow(row: WorkTaskAttemptRow): WorkTaskAttemptRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    workId: row.work_id,
    attemptNumber: row.attempt_number,
    providerId: row.provider_id,
    sessionId: row.session_id,
    status: row.status as WorkTaskAttemptStatus,
    idempotencyKey: row.idempotency_key,
    result: parseJsonOrNull<WorkTaskResult>(row.result_json),
    error: parseJsonOrNull<WorkTaskError>(row.error_json),
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function mapEventRow(row: WorkEventRow): WorkEventRecord {
  return {
    id: row.id,
    workId: row.work_id,
    taskId: row.task_id,
    projectId: row.project_id,
    eventType: row.event_type as WorkEventRecord["eventType"],
    actor: row.actor,
    idempotencyKey: row.idempotency_key,
    payload: parseJsonObject(row.payload_json),
    createdAt: row.created_at,
  };
}

export class SqliteWorkRepository implements IWorkRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if already aborted
      }
      throw error;
    }
  }

  private getWorkOrThrow(workId: string): WorkItemRecord {
    const row = this.db.prepare("SELECT * FROM work_items WHERE id = ?").get(workId) as
      | WorkItemRow
      | undefined;
    if (!row) {
      throw new WorkError(`Work item '${workId}' not found`, { details: { workId } });
    }
    return mapWorkItemRow(row);
  }

  private getTaskOrThrow(taskId: string): WorkTaskRecord {
    const row = this.db.prepare("SELECT * FROM work_tasks WHERE id = ?").get(taskId) as
      | WorkTaskRow
      | undefined;
    if (!row) {
      throw new WorkError(`Work task '${taskId}' not found`, { details: { taskId } });
    }
    return mapWorkTaskRow(row);
  }

  private getTasksForWork(workId: string): WorkTaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM work_tasks WHERE work_id = ? ORDER BY sequence ASC, created_at ASC")
      .all(workId) as unknown as WorkTaskRow[];
    return rows.map(mapWorkTaskRow);
  }

  private assertDependenciesSatisfied(task: WorkTaskRecord, allWorkTasks: WorkTaskRecord[]): void {
    if (task.dependencies.length === 0) {
      return;
    }
    const statusByKey = new Map<string, WorkTaskStatus>(
      allWorkTasks.map((t) => [t.planTaskKey, t.status]),
    );
    const unsatisfied: Array<{ key: string; status: string }> = [];
    for (const depKey of task.dependencies) {
      const depStatus = statusByKey.get(depKey);
      if (!depStatus || !SATISFIED_DEPENDENCY_STATUSES.has(depStatus)) {
        unsatisfied.push({ key: depKey, status: depStatus ?? "MISSING" });
      }
    }
    if (unsatisfied.length > 0) {
      throw new WorkError(
        `Cannot start or ready task '${task.planTaskKey}': unsatisfied dependencies (${unsatisfied.map((u) => `${u.key}:${u.status}`).join(", ")})`,
        {
          details: {
            taskId: task.id,
            planTaskKey: task.planTaskKey,
            unsatisfiedDependencies: unsatisfied,
          },
        },
      );
    }
  }

  private promotePendingTasks(workId: string, now: string): WorkTaskRecord[] {
    const tasks = this.getTasksForWork(workId);
    const statusByKey = new Map<string, WorkTaskStatus>(
      tasks.map((t) => [t.planTaskKey, t.status]),
    );
    const promoted: WorkTaskRecord[] = [];

    const updateStmt = this.db.prepare(
      `UPDATE work_tasks
       SET status = 'READY', version = version + 1, updated_at = ?
       WHERE id = ? AND status = 'PENDING' AND version = ?`,
    );

    for (const candidate of tasks) {
      if (candidate.status !== "PENDING") {
        continue;
      }
      const allSatisfied = candidate.dependencies.every((depKey) => {
        const depStatus = statusByKey.get(depKey);
        return depStatus !== undefined && SATISFIED_DEPENDENCY_STATUSES.has(depStatus);
      });
      if (!allSatisfied) {
        continue;
      }
      const res = updateStmt.run(now, candidate.id, candidate.version);
      if (Number(res.changes) > 0) {
        promoted.push(this.getTaskOrThrow(candidate.id));
      }
    }

    return promoted;
  }

  public createWork(work: WorkItemRecord): WorkItemRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO work_items (
            id, project_id, title, objective, description, status, priority,
            version, plan_json, report_json, linked_session_id, metadata_json,
            created_at, updated_at, started_at, completed_at, last_activity_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          work.id,
          work.projectId,
          work.title,
          work.objective,
          work.description,
          work.status,
          work.priority,
          work.version,
          work.plan ? JSON.stringify(work.plan) : null,
          work.report ? JSON.stringify(work.report) : null,
          work.linkedSessionId,
          JSON.stringify(work.metadata),
          work.createdAt,
          work.updatedAt,
          work.startedAt,
          work.completedAt,
          work.lastActivityAt,
        );
      return this.getWorkOrThrow(work.id);
    } catch (error) {
      if (error instanceof WorkError) {
        throw error;
      }
      throw new StorageError(`Failed to create work item ${work.id}`, {
        details: {
          workId: work.id,
          projectId: work.projectId,
          sqliteBusy: isSqliteBusyError(error),
        },
        cause: error,
      });
    }
  }

  public findWorkById(workId: string): WorkItemRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM work_items WHERE id = ?").get(workId) as
        | WorkItemRow
        | undefined;
      return row ? mapWorkItemRow(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find work item ${workId}`, {
        details: { workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listWorks(filter: WorkListFilter = {}): WorkItemRecord[] {
    try {
      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (filter.projectId) {
        clauses.push("project_id = ?");
        params.push(filter.projectId);
      }
      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = filter.limit ?? 50;
      params.push(limit);

      const rows = this.db
        .prepare(`SELECT * FROM work_items ${where} ORDER BY last_activity_at DESC LIMIT ?`)
        .all(...params) as unknown as WorkItemRow[];
      return rows.map(mapWorkItemRow);
    } catch (error) {
      throw new StorageError("Failed to list work items", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listActiveWorks(): WorkItemRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE status IN ('PLANNING', 'READY', 'RUNNING', 'PAUSED', 'BLOCKED')
           ORDER BY last_activity_at DESC`,
        )
        .all() as unknown as WorkItemRow[];
      return rows.map(mapWorkItemRow);
    } catch (error) {
      throw new StorageError("Failed to list active work items", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public transitionWorkStatus(input: TransitionWorkStatusInput): WorkItemRecord {
    assertValidWorkItemTransition(input.expectedStatus, input.nextStatus);
    const now = input.now ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        const current = this.getWorkOrThrow(input.workId);
        if (current.status !== input.expectedStatus || current.version !== input.expectedVersion) {
          throw new WorkError(
            `Concurrent or stale work item update for '${input.workId}': expected status=${input.expectedStatus} v=${input.expectedVersion}, actual status=${current.status} v=${current.version}`,
            {
              details: {
                conflict: true,
                workId: input.workId,
                expectedStatus: input.expectedStatus,
                expectedVersion: input.expectedVersion,
                actualStatus: current.status,
                actualVersion: current.version,
              },
            },
          );
        }

        const startedAt =
          input.startedAt !== undefined
            ? input.startedAt
            : input.nextStatus === "RUNNING" && !current.startedAt
              ? now
              : current.startedAt;
        const completedAt =
          input.completedAt !== undefined
            ? input.completedAt
            : input.nextStatus === "COMPLETED" || input.nextStatus === "CANCELLED"
              ? now
              : current.completedAt;
        const linkedSessionId =
          input.linkedSessionId !== undefined ? input.linkedSessionId : current.linkedSessionId;
        const reportJson =
          input.report !== undefined
            ? input.report
              ? JSON.stringify(input.report)
              : null
            : current.report
              ? JSON.stringify(current.report)
              : null;
        const metadataJson =
          input.metadata !== undefined
            ? JSON.stringify(input.metadata)
            : JSON.stringify(current.metadata);

        const res = this.db
          .prepare(
            `UPDATE work_items SET
              status = ?,
              version = version + 1,
              started_at = ?,
              completed_at = ?,
              linked_session_id = ?,
              report_json = ?,
              metadata_json = ?,
              updated_at = ?,
              last_activity_at = ?
            WHERE id = ? AND status = ? AND version = ?`,
          )
          .run(
            input.nextStatus,
            startedAt,
            completedAt,
            linkedSessionId,
            reportJson,
            metadataJson,
            now,
            now,
            input.workId,
            input.expectedStatus,
            input.expectedVersion,
          );

        if (Number(res.changes) === 0) {
          throw new WorkError(`CAS update failed for work item '${input.workId}'`, {
            details: { conflict: true, workId: input.workId },
          });
        }

        return this.getWorkOrThrow(input.workId);
      });
    } catch (error) {
      if (error instanceof WorkError || error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to transition work item ${input.workId}`, {
        details: { workId: input.workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public savePlanAndTasks(input: SavePlanAndTasksInput): {
    work: WorkItemRecord;
    tasks: WorkTaskRecord[];
  } {
    const nextStatus = input.nextStatus ?? "READY";
    assertValidWorkItemTransition("PLANNING", nextStatus);
    const now = input.now ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        const current = this.getWorkOrThrow(input.workId);
        if (current.status !== "PLANNING" || current.version !== input.expectedVersion) {
          throw new WorkError(
            `Cannot save plan for work '${input.workId}': expected status=PLANNING v=${input.expectedVersion}, actual status=${current.status} v=${current.version}`,
            {
              details: {
                conflict: true,
                workId: input.workId,
                actualStatus: current.status,
                actualVersion: current.version,
              },
            },
          );
        }

        const existingTasks = this.getTasksForWork(input.workId);
        if (existingTasks.length > 0) {
          throw new WorkError(
            `Work '${input.workId}' already has persisted tasks (${existingTasks.length}); refusing to overwrite existing task graph`,
            {
              details: { workId: input.workId, existingTaskCount: existingTasks.length },
            },
          );
        }

        const updateRes = this.db
          .prepare(
            `UPDATE work_items SET
              status = ?,
              version = version + 1,
              plan_json = ?,
              updated_at = ?,
              last_activity_at = ?
            WHERE id = ? AND status = 'PLANNING' AND version = ?`,
          )
          .run(
            nextStatus,
            JSON.stringify(input.plan),
            now,
            now,
            input.workId,
            input.expectedVersion,
          );

        if (Number(updateRes.changes) === 0) {
          throw new WorkError(`CAS update failed while saving plan for work '${input.workId}'`, {
            details: { conflict: true, workId: input.workId },
          });
        }

        const insertTask = this.db.prepare(
          `INSERT INTO work_tasks (
            id, work_id, plan_task_key, title, description, status, priority,
            sequence, dependencies_json, requires_approval, has_side_effects,
            assigned_provider, execution_attempts, last_attempt_id,
            result_json, error_json, version, created_at, started_at, completed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, 1, ?, NULL, NULL, ?)`,
        );

        for (const task of input.tasks) {
          const initialStatus: WorkTaskStatus =
            task.dependencies.length === 0 ? "READY" : "PENDING";
          insertTask.run(
            task.id ?? crypto.randomUUID(),
            input.workId,
            task.planTaskKey,
            task.title,
            task.description,
            initialStatus,
            task.priority,
            task.sequence,
            JSON.stringify(task.dependencies),
            task.requiresApproval ? 1 : 0,
            task.hasSideEffects ? 1 : 0,
            task.assignedProvider ?? null,
            now,
            now,
          );
        }

        return {
          work: this.getWorkOrThrow(input.workId),
          tasks: this.getTasksForWork(input.workId),
        };
      });
    } catch (error) {
      if (error instanceof WorkError || error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to save plan and tasks for work ${input.workId}`, {
        details: { workId: input.workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findTaskById(taskId: string): WorkTaskRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM work_tasks WHERE id = ?").get(taskId) as
        | WorkTaskRow
        | undefined;
      return row ? mapWorkTaskRow(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find work task ${taskId}`, {
        details: { taskId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listTasksByWork(workId: string): WorkTaskRecord[] {
    try {
      return this.getTasksForWork(workId);
    } catch (error) {
      throw new StorageError(`Failed to list tasks for work ${workId}`, {
        details: { workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listReadyTasks(workId: string): WorkTaskRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM work_tasks
           WHERE work_id = ? AND status = 'READY'
           ORDER BY sequence ASC, created_at ASC`,
        )
        .all(workId) as unknown as WorkTaskRow[];
      return rows.map(mapWorkTaskRow);
    } catch (error) {
      throw new StorageError(`Failed to list ready tasks for work ${workId}`, {
        details: { workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public transitionTaskStatus(input: TransitionTaskStatusInput): {
    task: WorkTaskRecord;
    promotedTasks: WorkTaskRecord[];
  } {
    assertValidWorkTaskTransition(input.expectedStatus, input.nextStatus);
    const now = input.now ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        const current = this.getTaskOrThrow(input.taskId);
        if (current.status !== input.expectedStatus || current.version !== input.expectedVersion) {
          throw new WorkError(
            `Concurrent or stale work task update for '${input.taskId}': expected status=${input.expectedStatus} v=${input.expectedVersion}, actual status=${current.status} v=${current.version}`,
            {
              details: {
                conflict: true,
                taskId: input.taskId,
                expectedStatus: input.expectedStatus,
                expectedVersion: input.expectedVersion,
                actualStatus: current.status,
                actualVersion: current.version,
              },
            },
          );
        }

        if (input.nextStatus === "READY" || input.nextStatus === "RUNNING") {
          const allTasks = this.getTasksForWork(current.workId);
          this.assertDependenciesSatisfied(current, allTasks);
        }

        const startedAt =
          input.startedAt !== undefined
            ? input.startedAt
            : input.nextStatus === "RUNNING" && !current.startedAt
              ? now
              : current.startedAt;
        const completedAt =
          input.completedAt !== undefined
            ? input.completedAt
            : input.nextStatus === "COMPLETED" ||
                input.nextStatus === "SKIPPED" ||
                input.nextStatus === "CANCELLED"
              ? now
              : current.completedAt;
        const assignedProvider =
          input.assignedProvider !== undefined ? input.assignedProvider : current.assignedProvider;
        const resultJson =
          input.result !== undefined
            ? input.result
              ? JSON.stringify(input.result)
              : null
            : current.result
              ? JSON.stringify(current.result)
              : null;
        const errorJson =
          input.error !== undefined
            ? input.error
              ? JSON.stringify(input.error)
              : null
            : current.error
              ? JSON.stringify(current.error)
              : null;

        const res = this.db
          .prepare(
            `UPDATE work_tasks SET
              status = ?,
              version = version + 1,
              assigned_provider = ?,
              result_json = ?,
              error_json = ?,
              started_at = ?,
              completed_at = ?,
              updated_at = ?
            WHERE id = ? AND status = ? AND version = ?`,
          )
          .run(
            input.nextStatus,
            assignedProvider,
            resultJson,
            errorJson,
            startedAt,
            completedAt,
            now,
            input.taskId,
            input.expectedStatus,
            input.expectedVersion,
          );

        if (Number(res.changes) === 0) {
          throw new WorkError(`CAS update failed for work task '${input.taskId}'`, {
            details: { conflict: true, taskId: input.taskId },
          });
        }

        this.db
          .prepare("UPDATE work_items SET last_activity_at = ?, updated_at = ? WHERE id = ?")
          .run(now, now, current.workId);

        const updatedTask = this.getTaskOrThrow(input.taskId);
        const promotedTasks =
          input.nextStatus === "COMPLETED" || input.nextStatus === "SKIPPED"
            ? this.promotePendingTasks(current.workId, now)
            : [];

        return { task: updatedTask, promotedTasks };
      });
    } catch (error) {
      if (error instanceof WorkError || error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to transition work task ${input.taskId}`, {
        details: { taskId: input.taskId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public startTaskAttempt(input: StartTaskAttemptInput): StartTaskAttemptOutcome {
    assertValidWorkTaskTransition(input.expectedStatus, "RUNNING");
    const now = input.now ?? new Date().toISOString();

    try {
      return this.runInTransaction(() => {
        // Idempotency check: if an attempt with this idempotencyKey already exists, return it
        const existingAttemptRow = this.db
          .prepare("SELECT * FROM work_task_attempts WHERE idempotency_key = ?")
          .get(input.idempotencyKey) as WorkTaskAttemptRow | undefined;

        if (existingAttemptRow) {
          const existingAttempt = mapAttemptRow(existingAttemptRow);
          if (existingAttempt.taskId !== input.taskId) {
            throw new WorkError(
              `Attempt idempotencyKey '${input.idempotencyKey}' already bound to task '${existingAttempt.taskId}'`,
              {
                details: {
                  idempotencyKey: input.idempotencyKey,
                  existingTaskId: existingAttempt.taskId,
                  requestedTaskId: input.taskId,
                },
              },
            );
          }
          return {
            task: this.getTaskOrThrow(input.taskId),
            attempt: existingAttempt,
            created: false,
          };
        }

        const current = this.getTaskOrThrow(input.taskId);
        if (current.status !== input.expectedStatus || current.version !== input.expectedVersion) {
          throw new WorkError(
            `Cannot start attempt for task '${input.taskId}': expected status=${input.expectedStatus} v=${input.expectedVersion}, actual status=${current.status} v=${current.version}`,
            {
              details: {
                conflict: true,
                taskId: input.taskId,
                actualStatus: current.status,
                actualVersion: current.version,
              },
            },
          );
        }

        const allTasks = this.getTasksForWork(current.workId);
        this.assertDependenciesSatisfied(current, allTasks);

        const attemptId = crypto.randomUUID();
        const attemptNumber = current.executionAttempts + 1;

        this.db
          .prepare(
            `INSERT INTO work_task_attempts (
              id, task_id, work_id, attempt_number, provider_id, session_id,
              status, idempotency_key, result_json, error_json, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, NULL, NULL, ?, NULL)`,
          )
          .run(
            attemptId,
            current.id,
            current.workId,
            attemptNumber,
            input.providerId,
            input.sessionId ?? null,
            input.idempotencyKey,
            now,
          );

        const updateRes = this.db
          .prepare(
            `UPDATE work_tasks SET
              status = 'RUNNING',
              version = version + 1,
              assigned_provider = ?,
              execution_attempts = ?,
              last_attempt_id = ?,
              started_at = COALESCE(started_at, ?),
              updated_at = ?
            WHERE id = ? AND status = ? AND version = ?`,
          )
          .run(
            input.providerId,
            attemptNumber,
            attemptId,
            now,
            now,
            current.id,
            input.expectedStatus,
            input.expectedVersion,
          );

        if (Number(updateRes.changes) === 0) {
          throw new WorkError(`CAS update failed starting attempt for task '${input.taskId}'`, {
            details: { conflict: true, taskId: input.taskId },
          });
        }

        this.db
          .prepare("UPDATE work_items SET last_activity_at = ?, updated_at = ? WHERE id = ?")
          .run(now, now, current.workId);

        const attemptRow = this.db
          .prepare("SELECT * FROM work_task_attempts WHERE id = ?")
          .get(attemptId) as unknown as WorkTaskAttemptRow;

        return {
          task: this.getTaskOrThrow(current.id),
          attempt: mapAttemptRow(attemptRow),
          created: true,
        };
      });
    } catch (error) {
      if (error instanceof WorkError || error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to start attempt for work task ${input.taskId}`, {
        details: { taskId: input.taskId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public finishTaskAttempt(input: FinishTaskAttemptInput): WorkTaskAttemptRecord {
    const completedAt = input.completedAt ?? new Date().toISOString();
    try {
      const res = this.db
        .prepare(
          `UPDATE work_task_attempts SET
            status = ?,
            session_id = COALESCE(?, session_id),
            result_json = ?,
            error_json = ?,
            completed_at = ?
          WHERE id = ?`,
        )
        .run(
          input.status,
          input.sessionId ?? null,
          input.result ? JSON.stringify(input.result) : null,
          input.error ? JSON.stringify(input.error) : null,
          completedAt,
          input.attemptId,
        );
      if (Number(res.changes) === 0) {
        throw new WorkError(`Work task attempt '${input.attemptId}' not found`, {
          details: { attemptId: input.attemptId },
        });
      }
      const row = this.db
        .prepare("SELECT * FROM work_task_attempts WHERE id = ?")
        .get(input.attemptId) as unknown as WorkTaskAttemptRow;
      return mapAttemptRow(row);
    } catch (error) {
      if (error instanceof WorkError) {
        throw error;
      }
      throw new StorageError(`Failed to finish task attempt ${input.attemptId}`, {
        details: { attemptId: input.attemptId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listTaskAttempts(taskId: string): WorkTaskAttemptRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM work_task_attempts WHERE task_id = ? ORDER BY attempt_number ASC")
        .all(taskId) as unknown as WorkTaskAttemptRow[];
      return rows.map(mapAttemptRow);
    } catch (error) {
      throw new StorageError(`Failed to list attempts for task ${taskId}`, {
        details: { taskId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public listRunningAttemptsByWork(workId: string): WorkTaskAttemptRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM work_task_attempts
           WHERE work_id = ? AND status = 'RUNNING'
           ORDER BY started_at ASC`,
        )
        .all(workId) as unknown as WorkTaskAttemptRow[];
      return rows.map(mapAttemptRow);
    } catch (error) {
      throw new StorageError(`Failed to list running attempts for work ${workId}`, {
        details: { workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public appendEvent(event: WorkEventRecord): AppendWorkEventResult {
    try {
      if (event.idempotencyKey) {
        const res = this.db
          .prepare(
            `INSERT OR IGNORE INTO work_events (
              id, work_id, task_id, project_id, event_type, actor,
              idempotency_key, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            event.id,
            event.workId,
            event.taskId,
            event.projectId,
            event.eventType,
            event.actor,
            event.idempotencyKey,
            JSON.stringify(event.payload),
            event.createdAt,
          );
        const inserted = Number(res.changes) > 0;
        const row = this.db
          .prepare("SELECT * FROM work_events WHERE idempotency_key = ?")
          .get(event.idempotencyKey) as unknown as WorkEventRow;
        return { event: mapEventRow(row), inserted };
      }

      this.db
        .prepare(
          `INSERT INTO work_events (
            id, work_id, task_id, project_id, event_type, actor,
            idempotency_key, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          event.id,
          event.workId,
          event.taskId,
          event.projectId,
          event.eventType,
          event.actor,
          JSON.stringify(event.payload),
          event.createdAt,
        );
      return { event, inserted: true };
    } catch (error) {
      throw new StorageError(`Failed to append work event ${event.id}`, {
        details: {
          eventId: event.id,
          workId: event.workId,
          sqliteBusy: isSqliteBusyError(error),
        },
        cause: error,
      });
    }
  }

  public listEventsByWork(workId: string, limit = 200): WorkEventRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM work_events
           WHERE work_id = ?
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?`,
        )
        .all(workId, limit) as unknown as WorkEventRow[];
      return rows.map(mapEventRow);
    } catch (error) {
      throw new StorageError(`Failed to list work events for ${workId}`, {
        details: { workId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
