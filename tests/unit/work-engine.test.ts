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

function createTempDir(prefix = "synapse-we-test-"): string {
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

function modelTextResponse(interactionId: string, text: string): ProviderTurnResponse {
  return {
    interactionId,
    status: "completed",
    outputText: text,
    toolCalls: [],
    outputSteps: [
      {
        type: "model_output",
        content: [{ type: "text", text }],
      },
    ],
    usage: { inputTokens: 15, outputTokens: 12, thoughtTokens: 0, totalTokens: 27 },
  };
}

function toolCallResponse(
  interactionId: string,
  callId: string,
  apiFunctionName: string,
  args: Record<string, unknown>,
): ProviderTurnResponse {
  return {
    interactionId,
    status: "requires_action",
    outputText: "",
    toolCalls: [{ callId, apiFunctionName, rawArguments: args }],
    outputSteps: [
      {
        type: "function_call",
        id: callId,
        name: apiFunctionName,
        arguments: args,
      },
    ],
    usage: { inputTokens: 20, outputTokens: 10, thoughtTokens: 0, totalTokens: 30 },
  };
}

function createMockAgentProvider(
  handler: (request: ProviderTurnRequest, turnIndex: number) => Promise<ProviderTurnResponse>,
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
      return handler(request, turn);
    },
  };
}

describe("WorkEngine orchestration through SynapseRuntime and AgentLoop", () => {
  it("runs complete lifecycle CREATE -> PLAN -> READY -> EXECUTE -> VERIFY -> COMPLETE using project-scoped AgentLoop & tools", async () => {
    const runtimeWs = createTempDir("synapse-rt-");
    const projectDir = createTempDir("synapse-synth-proj-");
    fs.writeFileSync(
      path.join(projectDir, "README.md"),
      "# Synthetic Project\nStatus: active\n",
      "utf8",
    );

    const provider = createMockAgentProvider(async (req, turn) => {
      if (turn === 1) {
        return toolCallResponse("int-1", "call-read-readme", "file__read", { path: "README.md" });
      }

      const lastStep = req.steps[req.steps.length - 1];
      const sawReadme =
        lastStep?.type === "function_result" &&
        JSON.stringify(lastStep.result).includes("Synthetic Project");
      const text = sawReadme
        ? "Observed Synthetic Project README.md successfully."
        : `Completed task turn ${turn} within isolated project context.`;

      return modelTextResponse(`int-${turn}`, text);
    });

    const runtime = SynapseRuntime.create({
      workspaceDir: runtimeWs,
      inMemoryDb: true,
      agentProvider: provider,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const project = runtime.projectRegistry.registerProject({
        name: "Synthetic Demo",
        rootPath: projectDir,
        description: "Controlled synthetic workspace",
      });

      const work = runtime.workEngine.createWork({
        projectId: project.id,
        title: "Analyze synthetic project",
        objective: "Analyze repository structure, documentation, and summarize findings.",
        priority: "HIGH",
      });
      expect(work.status).toBe("DRAFT");

      const planned = await runtime.workEngine.planWork(work.id, { constraints: ["read-only"] });
      expect(planned.work.status).toBe("READY");
      expect(planned.tasks.length).toBeGreaterThanOrEqual(3);

      const snapshot = await runtime.workEngine.runWork(work.id, { providerId: "mock-local" });
      expect(snapshot.work.status).toBe("COMPLETED");
      expect(snapshot.tasks.every((t) => t.status === "COMPLETED")).toBe(true);
      expect(snapshot.report.completedTasks).toBe(snapshot.tasks.length);
      expect(snapshot.tasks[0]?.result?.summary).toContain("Observed Synthetic Project README.md");

      const eventTypes = new Set(snapshot.events.map((e) => e.eventType));
      expect(eventTypes.has("WORK_CREATED")).toBe(true);
      expect(eventTypes.has("PLANNING_STARTED")).toBe(true);
      expect(eventTypes.has("PLAN_APPROVED")).toBe(true);
      expect(eventTypes.has("WORK_STARTED")).toBe(true);
      expect(eventTypes.has("TASK_STARTED")).toBe(true);
      expect(eventTypes.has("TASK_COMPLETED")).toBe(true);
      expect(eventTypes.has("WORK_COMPLETED")).toBe(true);

      const auditEvents = runtime.queryAudit({ operation: "file.read" });
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.status).toBe("COMPLETED");

      const completedMemories = runtime.memoryStore.listByProject(project.id, {
        category: "COMPLETED_WORK",
      });
      expect(completedMemories).toHaveLength(1);
    } finally {
      runtime.close();
    }
  });

  it("enforces cross-project WorkspaceGuard confinement when executing tasks via AgentLoop", async () => {
    const runtimeWs = createTempDir("synapse-rt-iso-");
    const projADir = createTempDir("synapse-iso-a-");
    const projBDir = createTempDir("synapse-iso-b-");
    const secretBFile = path.join(projBDir, "private-b.txt");
    fs.writeFileSync(secretBFile, "TOP_SECRET_PROJECT_B", "utf8");

    const provider = createMockAgentProvider(async (req, turn) => {
      if (turn === 1) {
        return toolCallResponse("int-iso-1", "call-escape-attempt", "file__read", {
          path: secretBFile,
        });
      }
      const lastStep = req.steps[req.steps.length - 1];
      const leaked = JSON.stringify(lastStep).includes("TOP_SECRET_PROJECT_B");
      return modelTextResponse(
        `int-iso-${turn}`,
        leaked ? "LEAKED" : "Blocked by policy as expected",
      );
    });

    const runtime = SynapseRuntime.create({
      workspaceDir: runtimeWs,
      inMemoryDb: true,
      agentProvider: provider,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const projA = runtime.projectRegistry.registerProject({ name: "Proj A", rootPath: projADir });
      runtime.projectRegistry.registerProject({ name: "Proj B", rootPath: projBDir });

      const work = runtime.workEngine.createWork({
        projectId: projA.id,
        title: "Isolated audit",
        objective: "Inspect files inside Project A only.",
      });
      await runtime.workEngine.planWork(work.id, { constraints: ["read-only"] });
      const snap = await runtime.workEngine.runWork(work.id, {
        providerId: "mock-local",
        maxTasks: 1,
      });

      expect(snap.tasks[0]?.result?.summary).toBe("Blocked by policy as expected");
      const deniedAudit = runtime.queryAudit({ operation: "file.read", status: "DENIED" });
      expect(deniedAudit).toHaveLength(1);
    } finally {
      runtime.close();
    }
  });

  it("handles provider failure gracefully without marking task completed or falling back to paid API", async () => {
    const runtimeWs = createTempDir("synapse-rt-fail-");
    const projectDir = createTempDir("synapse-proj-fail-");

    const flakyProvider = createMockAgentProvider(async () => {
      throw new AgentProviderError("Local provider temporarily offline");
    });

    const runtime = SynapseRuntime.create({
      workspaceDir: runtimeWs,
      inMemoryDb: true,
      agentProvider: flakyProvider,
      overrides: {
        logging: { level: "silent", pretty: false },
        agent: { maxRetries: 0 },
      },
    });

    try {
      const project = runtime.projectRegistry.registerProject({
        name: "Flaky Test",
        rootPath: projectDir,
      });
      const work = runtime.workEngine.createWork({
        projectId: project.id,
        title: "Resilient analysis",
        objective: "Inspect project documentation and summarize current status.",
      });
      await runtime.workEngine.planWork(work.id, { constraints: ["read-only"] });

      const failedSnap = await runtime.workEngine.runWork(work.id, { providerId: "mock-local" });
      expect(failedSnap.work.status).toBe("PAUSED");
      expect(failedSnap.tasks[0]?.status).toBe("FAILED");
      expect(failedSnap.tasks[0]?.error?.code).toBe("PROVIDER_UNAVAILABLE");
      expect(failedSnap.tasks[0]?.result).toBeNull();
    } finally {
      runtime.close();
    }
  });

  it("enforces human approval gates and supports cancellation cleanly", async () => {
    const runtimeWs = createTempDir("synapse-rt-appr-");
    const projectDir = createTempDir("synapse-proj-appr-");

    const approvalHandler: IApprovalHandler = {
      async requestApproval() {
        return {
          approved: false,
          approvedBy: "human-owner",
          reason: "Not ready yet",
        };
      },
    };

    const provider = createMockAgentProvider(async (_req, turn) =>
      modelTextResponse(`int-appr-${turn}`, "Task completed cleanly"),
    );

    const runtime = SynapseRuntime.create({
      workspaceDir: runtimeWs,
      inMemoryDb: true,
      agentProvider: provider,
      approvalHandler,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const project = runtime.projectRegistry.registerProject({
        name: "Approval Project",
        rootPath: projectDir,
      });
      const work = runtime.workEngine.createWork({
        projectId: project.id,
        title: "Implement controlled update",
        objective: "Implement a new configuration file and verify the workspace.",
      });
      await runtime.workEngine.planWork(work.id);

      const blockedSnap = await runtime.workEngine.runWork(work.id, { providerId: "mock-local" });
      expect(blockedSnap.work.status).toBe("BLOCKED");
      const mutTask = blockedSnap.tasks.find((t) => t.planTaskKey === "apply-authorized-changes");
      expect(mutTask?.status).toBe("FAILED");
      expect(mutTask?.error?.code).toBe("APPROVAL_DENIED");
      expect(blockedSnap.events.some((e) => e.eventType === "APPROVAL_REQUESTED")).toBe(true);
      expect(blockedSnap.events.some((e) => e.eventType === "APPROVAL_DENIED")).toBe(true);

      const cancelled = runtime.workEngine.cancelWork(work.id, "tester", "Aborted after denial");
      expect(cancelled.status).toBe("CANCELLED");
      expect(cancelled.report?.cancelledTasks).toBeGreaterThan(0);
    } finally {
      runtime.close();
    }
  });

  it("rebuilds project execution scope immediately when project .synapse/policy.jsonc is tightened on disk", async () => {
    const runtimeWs = createTempDir("synapse-rt-pol-");
    const projectDir = createTempDir("synapse-proj-pol-");
    fs.writeFileSync(path.join(projectDir, "notes.txt"), "hello policy", "utf8");

    const provider = createMockAgentProvider(async (req, turn) => {
      if (turn === 1 || turn === 3) {
        return toolCallResponse(`int-pol-${turn}`, `call-read-${turn}`, "file__read", {
          path: "notes.txt",
        });
      }
      const lastStep = req.steps[req.steps.length - 1];
      const denied = JSON.stringify(lastStep).includes("DENIED");
      return modelTextResponse(`int-pol-${turn}`, denied ? "POLICY_DENIED" : "POLICY_ALLOWED");
    });

    const runtime = SynapseRuntime.create({
      workspaceDir: runtimeWs,
      inMemoryDb: true,
      agentProvider: provider,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const proj = runtime.projectRegistry.registerProject({
        name: "Dynamic Policy Project",
        rootPath: projectDir,
      });
      const work = runtime.workEngine.createWork({
        projectId: proj.id,
        title: "Policy reload test",
        objective: "Read project files before and after tightening project policy.",
      });
      await runtime.workEngine.planWork(work.id, { constraints: ["read-only"] });

      // Task 1: no project policy yet -> file.read AUTO allowed
      const snap1 = await runtime.workEngine.runWork(work.id, {
        providerId: "mock-local",
        maxTasks: 1,
      });
      expect(snap1.tasks[0]?.result?.summary).toBe("POLICY_ALLOWED");

      // Tighten project policy on disk to DENY file.read
      fs.mkdirSync(path.join(projectDir, ".synapse"), { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, ".synapse", "policy.jsonc"),
        JSON.stringify({ version: 1, operations: { "file.read": "DENIED" } }),
        "utf8",
      );

      // Task 2: cached scope must NOT reuse stale PolicyEngine; file.read is now DENIED
      const snap2 = await runtime.workEngine.runWork(work.id, {
        providerId: "mock-local",
        maxTasks: 1,
      });
      expect(snap2.tasks[1]?.result?.summary).toBe("POLICY_DENIED");
    } finally {
      runtime.close();
    }
  });
});
