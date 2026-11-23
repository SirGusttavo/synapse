import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StorageError, WorkError } from "../../src/kernel/errors.js";
import type { ProjectRecord, WorkItemRecord, WorkPlan } from "../../src/kernel/work-types.js";
import {
  isValidWorkItemTransition,
  isValidWorkTaskTransition,
  SqliteProjectRepository,
  SqliteWorkRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-work-repo-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeProject(id = "proj-1", rootPath = "C:\\workspaces\\proj-1"): ProjectRecord {
  const now = new Date().toISOString();
  return {
    id,
    name: "Project One",
    rootPath,
    description: "Test project",
    status: "ACTIVE",
    policyFilePath: null,
    metadata: { stack: ["typescript"] },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeWork(id = "work-1", projectId = "proj-1"): WorkItemRecord {
  const now = new Date().toISOString();
  return {
    id,
    projectId,
    title: "Audit repository",
    objective: "Inspect repository and summarize pending items",
    description: "Read-only audit",
    status: "DRAFT",
    priority: "HIGH",
    version: 1,
    plan: null,
    report: null,
    linkedSessionId: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    completedAt: null,
    lastActivityAt: now,
  };
}

function makePlan(): WorkPlan {
  return {
    version: 1,
    strategy: "deterministic",
    summary: "Three-step analysis plan",
    stages: [{ id: "stage-1", title: "Analysis", description: "Inspect repo", order: 1 }],
    tasks: [
      {
        key: "t1",
        stageId: "stage-1",
        title: "Inspect structure",
        description: "List files",
        priority: "HIGH",
        sequence: 1,
        dependencies: [],
        acceptanceCriteria: ["Structure recorded"],
        requiresApproval: false,
        hasSideEffects: false,
      },
      {
        key: "t2",
        stageId: "stage-1",
        title: "Inspect docs",
        description: "Read README",
        priority: "MEDIUM",
        sequence: 2,
        dependencies: ["t1"],
        acceptanceCriteria: ["Docs summarized"],
        requiresApproval: false,
        hasSideEffects: false,
      },
      {
        key: "t3",
        stageId: "stage-1",
        title: "Compile report",
        description: "Build final plan",
        priority: "HIGH",
        sequence: 3,
        dependencies: ["t1", "t2"],
        acceptanceCriteria: ["Report produced"],
        requiresApproval: false,
        hasSideEffects: false,
      },
    ],
    completionCriteria: ["All tasks completed"],
    risks: [],
    approvalRequirements: [],
    impossibleTasks: [],
    informationGaps: [],
    generatedAt: new Date().toISOString(),
  };
}

describe("Work state machines & SqliteWorkRepository", () => {
  it("enforces closed state machine invariants for WorkItem and WorkTask", () => {
    expect(isValidWorkItemTransition("DRAFT", "PLANNING")).toBe(true);
    expect(isValidWorkItemTransition("COMPLETED", "RUNNING")).toBe(false);
    expect(isValidWorkItemTransition("COMPLETED", "READY")).toBe(false);
    expect(isValidWorkItemTransition("CANCELLED", "RUNNING")).toBe(false);
    expect(isValidWorkItemTransition("DRAFT", "COMPLETED")).toBe(false);

    expect(isValidWorkTaskTransition("PENDING", "READY")).toBe(true);
    expect(isValidWorkTaskTransition("READY", "RUNNING")).toBe(true);
    expect(isValidWorkTaskTransition("RUNNING", "COMPLETED")).toBe(true);
    // Failure can never be recorded directly as completion
    expect(isValidWorkTaskTransition("FAILED", "COMPLETED")).toBe(false);
    expect(isValidWorkTaskTransition("COMPLETED", "RUNNING")).toBe(false);
    expect(isValidWorkTaskTransition("COMPLETED", "FAILED")).toBe(false);
    expect(isValidWorkTaskTransition("PENDING", "RUNNING")).toBe(false);
  });

  it("enforces referential integrity against projects table", () => {
    const database = new SynapseDatabase(":memory:");
    try {
      const workRepo = new SqliteWorkRepository(database.db);
      expect(() => workRepo.createWork(makeWork("work-orphan", "missing-project"))).toThrow(
        StorageError,
      );
    } finally {
      database.close();
    }
  });

  it("saves plan & tasks atomically, enforces dependencies, and auto-promotes dependents on completion", () => {
    const database = new SynapseDatabase(":memory:");
    try {
      const projectRepo = new SqliteProjectRepository(database.db);
      const workRepo = new SqliteWorkRepository(database.db);
      projectRepo.create(makeProject());

      const created = workRepo.createWork(makeWork());
      const planning = workRepo.transitionWorkStatus({
        workId: created.id,
        expectedStatus: "DRAFT",
        expectedVersion: created.version,
        nextStatus: "PLANNING",
      });
      expect(planning.version).toBe(2);

      const plan = makePlan();
      const { work: readyWork, tasks } = workRepo.savePlanAndTasks({
        workId: planning.id,
        expectedVersion: planning.version,
        plan,
        tasks: plan.tasks.map((t) => ({
          planTaskKey: t.key,
          title: t.title,
          description: t.description,
          priority: t.priority,
          sequence: t.sequence,
          dependencies: t.dependencies,
          requiresApproval: t.requiresApproval,
          hasSideEffects: t.hasSideEffects,
        })),
      });

      expect(readyWork.status).toBe("READY");
      expect(tasks).toHaveLength(3);
      expect(tasks[0]?.status).toBe("READY");
      expect(tasks[1]?.status).toBe("PENDING");
      expect(tasks[2]?.status).toBe("PENDING");

      const [t1, t2] = tasks;
      if (!t1 || !t2) {
        throw new Error("Expected at least two tasks");
      }

      // Cannot ready/start t2 while t1 is not completed
      expect(() =>
        workRepo.transitionTaskStatus({
          taskId: t2.id,
          expectedStatus: "PENDING",
          expectedVersion: t2.version,
          nextStatus: "READY",
        }),
      ).toThrow(WorkError);

      // Start and complete t1 via attempt tracking
      const started = workRepo.startTaskAttempt({
        taskId: t1.id,
        expectedStatus: "READY",
        expectedVersion: t1.version,
        providerId: "mock-provider",
        idempotencyKey: `attempt:${t1.id}:1`,
      });
      expect(started.created).toBe(true);
      expect(started.task.status).toBe("RUNNING");
      expect(started.task.executionAttempts).toBe(1);

      // Idempotent duplicate attempt call returns the same attempt without creating a second one
      const duplicate = workRepo.startTaskAttempt({
        taskId: t1.id,
        expectedStatus: "READY",
        expectedVersion: t1.version,
        providerId: "mock-provider",
        idempotencyKey: `attempt:${t1.id}:1`,
      });
      expect(duplicate.created).toBe(false);
      expect(duplicate.attempt.id).toBe(started.attempt.id);
      expect(workRepo.listTaskAttempts(t1.id)).toHaveLength(1);

      workRepo.finishTaskAttempt({
        attemptId: started.attempt.id,
        status: "COMPLETED",
        result: { summary: "Done t1", completedAt: new Date().toISOString() },
      });

      const { task: completedT1, promotedTasks } = workRepo.transitionTaskStatus({
        taskId: t1.id,
        expectedStatus: "RUNNING",
        expectedVersion: started.task.version,
        nextStatus: "COMPLETED",
        result: { summary: "Done t1", completedAt: new Date().toISOString() },
      });

      expect(completedT1.status).toBe("COMPLETED");
      expect(promotedTasks.map((t) => t.planTaskKey)).toEqual(["t2"]);
      expect(workRepo.findTaskById(t2.id)?.status).toBe("READY");
    } finally {
      database.close();
    }
  });

  it("rejects stale CAS concurrent transitions and deduplicates events by idempotencyKey", () => {
    const database = new SynapseDatabase(":memory:");
    try {
      const projectRepo = new SqliteProjectRepository(database.db);
      const workRepo = new SqliteWorkRepository(database.db);
      projectRepo.create(makeProject());

      const created = workRepo.createWork(makeWork());
      const v2 = workRepo.transitionWorkStatus({
        workId: created.id,
        expectedStatus: "DRAFT",
        expectedVersion: 1,
        nextStatus: "PLANNING",
      });
      expect(v2.version).toBe(2);

      // Concurrent actor still holding version 1 fails with conflict
      let caught: unknown;
      try {
        workRepo.transitionWorkStatus({
          workId: created.id,
          expectedStatus: "DRAFT",
          expectedVersion: 1,
          nextStatus: "CANCELLED",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(WorkError);
      expect((caught as WorkError).details?.conflict).toBe(true);

      // Idempotent event append
      const now = new Date().toISOString();
      const first = workRepo.appendEvent({
        id: "ev-1",
        workId: created.id,
        taskId: null,
        projectId: "proj-1",
        eventType: "WORK_CREATED",
        actor: "system",
        idempotencyKey: "work-created:work-1",
        payload: { title: created.title },
        createdAt: now,
      });
      const second = workRepo.appendEvent({
        id: "ev-2",
        workId: created.id,
        taskId: null,
        projectId: "proj-1",
        eventType: "WORK_CREATED",
        actor: "system",
        idempotencyKey: "work-created:work-1",
        payload: { title: created.title },
        createdAt: now,
      });
      expect(first.inserted).toBe(true);
      expect(second.inserted).toBe(false);
      expect(second.event.id).toBe("ev-1");
      expect(workRepo.listEventsByWork(created.id)).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("persists work items, tasks, attempts, and events across file-backed database restarts", () => {
    const dir = createTempDir("synapse-work-restart-");
    const dbPath = path.join(dir, ".synapse", "synapse.db");

    const db1 = new SynapseDatabase(dbPath);
    try {
      const projectRepo = new SqliteProjectRepository(db1.db);
      const workRepo = new SqliteWorkRepository(db1.db);
      projectRepo.create(makeProject("proj-r", dir));

      const w = workRepo.createWork(makeWork("work-r", "proj-r"));
      const wPlanning = workRepo.transitionWorkStatus({
        workId: w.id,
        expectedStatus: "DRAFT",
        expectedVersion: w.version,
        nextStatus: "PLANNING",
      });
      const plan = makePlan();
      workRepo.savePlanAndTasks({
        workId: wPlanning.id,
        expectedVersion: wPlanning.version,
        plan,
        tasks: plan.tasks.map((t) => ({
          planTaskKey: t.key,
          title: t.title,
          description: t.description,
          priority: t.priority,
          sequence: t.sequence,
          dependencies: t.dependencies,
          requiresApproval: t.requiresApproval,
          hasSideEffects: t.hasSideEffects,
        })),
      });
      workRepo.appendEvent({
        id: "ev-persist",
        workId: "work-r",
        taskId: null,
        projectId: "proj-r",
        eventType: "PLAN_APPROVED",
        actor: "planner",
        idempotencyKey: "plan-approved:work-r",
        payload: { taskCount: 3 },
        createdAt: new Date().toISOString(),
      });
    } finally {
      db1.close();
    }

    const db2 = new SynapseDatabase(dbPath);
    try {
      const workRepo = new SqliteWorkRepository(db2.db);
      const restored = workRepo.findWorkById("work-r");
      expect(restored).not.toBeNull();
      expect(restored?.status).toBe("READY");
      expect(restored?.plan?.tasks).toHaveLength(3);
      expect(workRepo.listTasksByWork("work-r")).toHaveLength(3);
      expect(workRepo.listEventsByWork("work-r")).toHaveLength(1);
    } finally {
      db2.close();
    }
  });
});
