import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentProviderError } from "../../src/kernel/errors.js";
import type {
  IAgentProvider,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import type { IApprovalHandler } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-recovery-int-"): string {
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

function createSyntheticProject(rootDir: string): void {
  fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, "README.md"),
    "# Synthetic Workspace\n\nControlled synthetic project for SYNAPSE Stage 2 validation.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(rootDir, "src", "app.ts"),
    "export const APP_NAME = 'synthetic-app';\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(rootDir, "docs", "backlog.md"),
    "# Backlog\n- [ ] Add health check\n- [ ] Document deployment limits\n",
    "utf8",
  );
}

function createMockProvider(
  onTurn: (req: ProviderTurnRequest, turn: number) => Promise<ProviderTurnResponse>,
): IAgentProvider {
  let turn = 0;
  return {
    id: "mock-local",
    displayName: "Mock Local Provider",
    metadata: {
      id: "mock-local",
      displayName: "Mock Local Provider",
      locality: "local",
      costClass: "free",
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: false,
        supportsReasoningState: false,
        maxContextTokens: 32_000,
      },
    },
    isConfigured: () => true,
    async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
      turn += 1;
      return onTurn(request, turn);
    },
  };
}

function textResponse(id: string, text: string): ProviderTurnResponse {
  return {
    interactionId: id,
    status: "completed",
    outputText: text,
    toolCalls: [],
    outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
    usage: { inputTokens: 12, outputTokens: 10, thoughtTokens: 0, totalTokens: 22 },
  };
}

describe("Stage 2 Mandatory Restart, Recovery & Reconciliation Integration Suite", () => {
  it("survives process restart after completing 1 task and crashing mid-task 2, preserves progress without replaying task 1, resumes, finishes, and produces a verifiable report", async () => {
    const synapseWs = createTempDir("synapse-state-");
    const projectDir = createTempDir("synapse-synthetic-proj-");
    createSyntheticProject(projectDir);

    const executedTaskKeysPhase1: string[] = [];
    const executedTaskKeysPhase2: string[] = [];

    let workId = "";
    let task1Id = "";
    let task2Id = "";

    // --- PROCESS INSTANCE #1 ---
    const provider1 = createMockProvider(async (req, turn) => {
      const promptText = JSON.stringify(req.steps);
      if (turn === 1) {
        executedTaskKeysPhase1.push("inspect-structure");
        return {
          interactionId: "p1-t1",
          status: "requires_action",
          outputText: "",
          toolCalls: [
            {
              callId: "call-list-root",
              apiFunctionName: "file__list",
              rawArguments: { path: "." },
            },
          ],
          outputSteps: [
            {
              type: "function_call",
              id: "call-list-root",
              name: "file__list",
              arguments: { path: "." },
            },
          ],
          usage: { inputTokens: 15, outputTokens: 8, thoughtTokens: 0, totalTokens: 23 },
        };
      }

      expect(promptText).toContain("README.md");
      return textResponse(
        "p1-t2",
        "Observed synthetic project root containing README.md, src/, and docs/.",
      );
    });

    const runtime1 = SynapseRuntime.create({
      workspaceDir: synapseWs,
      agentProvider: provider1,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      // 1. Register synthetic project
      const project = runtime1.projectRegistry.registerProject({
        name: "Synthetic Validation Project",
        rootPath: projectDir,
        description: "Isolated synthetic project for Stage 2 recovery testing",
        metadata: { stack: ["typescript"] },
      });

      // 2. Register initial observed memory
      runtime1.memoryStore.record({
        projectId: project.id,
        category: "USER_INSTRUCTIONS",
        title: "Read-only audit constraint",
        content: "Inspect only; do not modify project files during analysis.",
        origin: "USER_PROVIDED",
        sourceRef: "user:setup",
      });

      // 3-5. Create work, generate structured plan (>= 3 tasks), persist in SQLite
      const work = runtime1.workEngine.createWork({
        projectId: project.id,
        title: "Synthetic project status analysis",
        objective:
          "Analyze the current state of the synthetic project, identify pending backlog items, prioritize them, and produce an execution plan.",
        priority: "HIGH",
      });
      workId = work.id;

      const planned = await runtime1.workEngine.planWork(work.id, {
        constraints: ["read-only"],
      });
      expect(planned.tasks.length).toBeGreaterThanOrEqual(3);
      task1Id = planned.tasks[0]?.id ?? "";
      task2Id = planned.tasks[1]?.id ?? "";

      // 6. Execute task 1 cleanly
      const afterTask1 = await runtime1.workEngine.runWork(work.id, {
        providerId: "mock-local",
        maxTasks: 1,
      });
      expect(afterTask1.work.status).toBe("PAUSED");
      expect(afterTask1.tasks[0]?.status).toBe("COMPLETED");
      expect(afterTask1.tasks[0]?.executionAttempts).toBe(1);
      expect(executedTaskKeysPhase1).toEqual(["inspect-structure"]);

      // 7. Simulate abrupt crash mid-execution of read-only task 2 (left RUNNING in SQLite)
      const runningWork = runtime1.workRepository.transitionWorkStatus({
        workId: work.id,
        expectedStatus: "PAUSED",
        expectedVersion: afterTask1.work.version,
        nextStatus: "RUNNING",
      });
      expect(runningWork.status).toBe("RUNNING");

      const t2BeforeCrash = runtime1.workRepository.findTaskById(task2Id);
      if (!t2BeforeCrash) {
        throw new Error("Expected task2");
      }
      runtime1.workRepository.startTaskAttempt({
        taskId: t2BeforeCrash.id,
        expectedStatus: "READY",
        expectedVersion: t2BeforeCrash.version,
        providerId: "mock-local",
        idempotencyKey: `attempt:${t2BeforeCrash.id}:1`,
      });
    } finally {
      // Abrupt shutdown of process instance #1
      runtime1.close();
    }

    // --- PROCESS INSTANCE #2 (FRESH RUNTIME, SAME FILE-BACKED SQLITE) ---
    const provider2 = createMockProvider(async (req, turn) => {
      const prompt = JSON.stringify(req.steps);
      if (prompt.includes("review-docs-and-state")) {
        executedTaskKeysPhase2.push("review-docs-and-state");
      } else if (prompt.includes("synthesize-findings")) {
        executedTaskKeysPhase2.push("synthesize-findings");
      } else if (prompt.includes("inspect-structure")) {
        executedTaskKeysPhase2.push("inspect-structure");
      }
      return textResponse(`p2-t${turn}`, `Phase 2 completed turn ${turn} cleanly.`);
    });

    const runtime2 = SynapseRuntime.create({
      workspaceDir: synapseWs,
      agentProvider: provider2,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      // 8-10. Recover & resume work on restarted runtime
      const resumed = await runtime2.workEngine.resumeWork(workId, {
        providerId: "mock-local",
      });

      // Verify recovery reconciled task 2 safely and preserved task 1
      expect(resumed.recovery).not.toBeNull();
      expect(resumed.recovery?.interruptedAttemptsClosed).toBe(1);
      expect(resumed.recovery?.requiresHumanIntervention).toBe(false);
      expect(
        resumed.recovery?.recoveredTasks.some(
          (r) => r.taskId === task1Id && r.action === "kept_completed",
        ),
      ).toBe(true);
      expect(
        resumed.recovery?.recoveredTasks.some(
          (r) => r.taskId === task2Id && r.action === "requeued_ready",
        ),
      ).toBe(true);

      // 11-12. Verify task 1 was NEVER re-executed, and remaining tasks finished work
      expect(executedTaskKeysPhase2).not.toContain("inspect-structure");
      expect(executedTaskKeysPhase2).toEqual(["review-docs-and-state", "synthesize-findings"]);
      expect(resumed.snapshot.work.status).toBe("COMPLETED");
      expect(resumed.snapshot.tasks.every((t) => t.status === "COMPLETED")).toBe(true);

      const finalTask1 = resumed.snapshot.tasks.find((t) => t.id === task1Id);
      const finalTask2 = resumed.snapshot.tasks.find((t) => t.id === task2Id);
      expect(finalTask1?.executionAttempts).toBe(1);
      // Task 2 preserves both attempt #1 (INTERRUPTED) and attempt #2 (COMPLETED)
      expect(finalTask2?.executionAttempts).toBe(2);
      const t2Attempts = resumed.snapshot.attemptsByTaskId[task2Id] ?? [];
      expect(t2Attempts.map((a) => a.status)).toEqual(["INTERRUPTED", "COMPLETED"]);

      // 13. Verify consolidated report and auditable lifecycle events
      const report = resumed.snapshot.report;
      expect(report.finalStatus).toBe("COMPLETED");
      expect(report.completedTasks).toBe(report.totalTasks);
      expect(report.failedTasks).toBe(0);
      expect(report.taskSummaries).toHaveLength(3);
      expect(resumed.snapshot.events.some((e) => e.eventType === "TASK_INTERRUPTED")).toBe(true);
      expect(resumed.snapshot.events.some((e) => e.eventType === "WORK_RESUMED")).toBe(true);
      expect(resumed.snapshot.events.some((e) => e.eventType === "WORK_COMPLETED")).toBe(true);
    } finally {
      runtime2.close();
    }
  });

  it("blocks automatic replay of an interrupted side-effect task until explicit human reconciliation", async () => {
    const synapseWs = createTempDir("synapse-sidefx-state-");
    const projectDir = createTempDir("synapse-sidefx-proj-");
    createSyntheticProject(projectDir);

    let workId = "";
    let sideEffectTaskId = "";

    const approveAll: IApprovalHandler = {
      async requestApproval() {
        return { approved: true, approvedBy: "operator" };
      },
    };

    const provider1 = createMockProvider(async (_req, turn) =>
      textResponse(`s1-${turn}`, `Completed step ${turn}`),
    );

    const runtime1 = SynapseRuntime.create({
      workspaceDir: synapseWs,
      agentProvider: provider1,
      approvalHandler: approveAll,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const proj = runtime1.projectRegistry.registerProject({
        name: "SideFX Project",
        rootPath: projectDir,
      });
      const work = runtime1.workEngine.createWork({
        projectId: proj.id,
        title: "Update config file",
        objective: "Implement a configuration update and verify the project.",
      });
      workId = work.id;
      const planned = await runtime1.workEngine.planWork(work.id);

      // Run first 3 read-only tasks cleanly
      const after3 = await runtime1.workEngine.runWork(work.id, {
        providerId: "mock-local",
        maxTasks: 3,
      });
      expect(after3.work.status).toBe("PAUSED");

      const mutTask = planned.tasks.find((t) => t.hasSideEffects);
      if (!mutTask) {
        throw new Error("Expected mutating task in plan");
      }
      sideEffectTaskId = mutTask.id;

      // Simulate crash while side-effect task is RUNNING
      const freshMut = runtime1.workRepository.findTaskById(sideEffectTaskId);
      if (!freshMut) {
        throw new Error("Expected freshMut");
      }
      runtime1.workRepository.transitionWorkStatus({
        workId: work.id,
        expectedStatus: "PAUSED",
        expectedVersion: after3.work.version,
        nextStatus: "RUNNING",
      });
      runtime1.workRepository.startTaskAttempt({
        taskId: freshMut.id,
        expectedStatus: "READY",
        expectedVersion: freshMut.version,
        providerId: "mock-local",
        idempotencyKey: `attempt:${freshMut.id}:1`,
      });
    } finally {
      runtime1.close();
    }

    // Restart: resumeWork MUST block auto-replay of the side-effect task
    let phase2Calls = 0;
    const provider2 = createMockProvider(async (_req, turn) => {
      phase2Calls += 1;
      return textResponse(`s2-${turn}`, `Verified post-reconciliation turn ${turn}`);
    });

    const runtime2 = SynapseRuntime.create({
      workspaceDir: synapseWs,
      agentProvider: provider2,
      approvalHandler: approveAll,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const blocked = await runtime2.workEngine.resumeWork(workId, { providerId: "mock-local" });
      expect(blocked.recovery?.requiresHumanIntervention).toBe(true);
      expect(blocked.snapshot.work.status).toBe("BLOCKED");
      expect(phase2Calls).toBe(0);

      const blockedTask = blocked.snapshot.tasks.find((t) => t.id === sideEffectTaskId);
      expect(blockedTask?.status).toBe("WAITING_APPROVAL");
      expect(blockedTask?.error?.reconciliationRequired).toBe(true);

      // Repeated resume while still BLOCKED remains idempotent and executes 0 provider calls
      const stillBlocked = await runtime2.workEngine.resumeWork(workId, {
        providerId: "mock-local",
      });
      expect(stillBlocked.snapshot.work.status).toBe("BLOCKED");
      expect(phase2Calls).toBe(0);

      // Human reconciles: confirms external side effect already applied -> skip
      const reconciled = runtime2.workEngine.reconcileTask(
        workId,
        sideEffectTaskId,
        "skip",
        "human-reviewer",
        "Verified change already present on disk",
      );
      expect(reconciled.status).toBe("SKIPPED");

      // Now work resumes cleanly and completes remaining verification task
      const finished = await runtime2.workEngine.resumeWork(workId, { providerId: "mock-local" });
      expect(finished.snapshot.work.status).toBe("COMPLETED");
      expect(finished.snapshot.report.skippedTasks).toBe(1);
      expect(finished.snapshot.events.some((e) => e.eventType === "TASK_RECONCILED")).toBe(true);
    } finally {
      runtime2.close();
    }
  });

  it("resumes cleanly after provider outage across restarts when retryFailedTasks is enabled", async () => {
    const synapseWs = createTempDir("synapse-outage-state-");
    const projectDir = createTempDir("synapse-outage-proj-");
    createSyntheticProject(projectDir);

    let workId = "";
    const failingProvider = createMockProvider(async () => {
      throw new AgentProviderError("Provider offline");
    });

    const rt1 = SynapseRuntime.create({
      workspaceDir: synapseWs,
      agentProvider: failingProvider,
      overrides: {
        logging: { level: "silent", pretty: false },
        agent: { maxRetries: 0 },
      },
    });
    try {
      const proj = rt1.projectRegistry.registerProject({
        name: "Outage Demo",
        rootPath: projectDir,
      });
      const work = rt1.workEngine.createWork({
        projectId: proj.id,
        title: "Outage resilient audit",
        objective: "Analyze repository structure and report technical status.",
      });
      workId = work.id;
      await rt1.workEngine.planWork(work.id, { constraints: ["read-only"] });
      const failed = await rt1.workEngine.runWork(work.id, { providerId: "mock-local" });
      expect(failed.work.status).toBe("PAUSED");
      expect(failed.tasks[0]?.status).toBe("FAILED");
    } finally {
      rt1.close();
    }

    const healthyProvider = createMockProvider(async (_req, turn) =>
      textResponse(`healthy-${turn}`, `Completed after recovery turn ${turn}`),
    );
    const rt2 = SynapseRuntime.create({
      workspaceDir: synapseWs,
      agentProvider: healthyProvider,
      overrides: { logging: { level: "silent", pretty: false } },
    });
    try {
      const resumed = await rt2.workEngine.resumeWork(workId, {
        providerId: "mock-local",
        retryFailedTasks: true,
      });
      expect(resumed.snapshot.work.status).toBe("COMPLETED");
      expect(resumed.snapshot.tasks[0]?.executionAttempts).toBe(2);
      const t0Attempts =
        resumed.snapshot.attemptsByTaskId[resumed.snapshot.tasks[0]?.id ?? ""] ?? [];
      expect(t0Attempts.map((a) => a.status)).toEqual(["FAILED", "COMPLETED"]);
    } finally {
      rt2.close();
    }
  });
});
