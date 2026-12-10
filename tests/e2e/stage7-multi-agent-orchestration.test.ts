import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  IAgentProvider,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

describe("Stage 7 — Multi-Agent Orchestration E2E & First Complete Operational Scenario", () => {
  it("executes the full Section 11 scenario (Coordinator -> Architect || Researcher -> Analyst -> Independent Reviewer -> Consolidation -> WorkOrder) and persists across restart", async () => {
    const workspaceDir = makeTempDir("synapse-s7-e2e-");
    const projectDir = path.join(workspaceDir, "demo-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "README.md"), "# Demo Architecture Project\n", "utf8");

    let activeConcurrent = 0;
    let maxObservedConcurrency = 0;
    const executedRoles: string[] = [];

    const controlledLocalProvider: IAgentProvider = {
      id: "ollama",
      displayName: "Controlled Local Ollama (Stage 7 E2E)",
      metadata: {
        id: "ollama",
        displayName: "Controlled Local Ollama",
        locality: "local",
        costClass: "free",
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsReasoningState: false,
          maxContextTokens: 64_000,
        },
      },
      isConfigured: () => true,
      async generateInteraction(req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
        activeConcurrent += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeConcurrent);
        await new Promise((r) => setTimeout(r, 35));
        activeConcurrent -= 1;

        const sys = req.systemInstruction;
        let text = "Consolidated architectural proposal with verified findings.";
        if (sys.includes("(ARCHITECT)")) {
          executedRoles.push("ARCHITECT");
          text = "Architecture finding: clean kernel boundary, recommend isolating adapters.";
        } else if (sys.includes("(RESEARCHER)")) {
          executedRoles.push("RESEARCHER");
          text = "Research evidence: verified retry-after backoff and Ed25519 trust patterns.";
        } else if (sys.includes("(ANALYST)")) {
          executedRoles.push("ANALYST");
          text = "Prioritized Evolution Proposal: P1 adapter unification, P2 checkpoint recovery.";
        } else if (sys.includes("(REVIEWER)")) {
          executedRoles.push("REVIEWER");
          text =
            "VERDICT: APPROVED\nIndependent audit confirmed provenance, bounded scope, and zero security regressions.";
        } else if (sys.includes("(COORDINATOR)")) {
          executedRoles.push("COORDINATOR");
          text =
            "Final Executive Deliverable: Architecture analyzed, issues prioritized, independently approved, ready for operator review.";
        }

        return {
          interactionId: `e2e-${executedRoles.length}`,
          status: "completed",
          outputText: text,
          toolCalls: [],
          outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
          usage: { inputTokens: 120, outputTokens: 60, thoughtTokens: 0, totalTokens: 180 },
        };
      },
    };

    const runtime = SynapseRuntime.create({
      workspaceDir,
      agentProvider: controlledLocalProvider,
    });

    let runId = "";
    let workOrderId = "";

    try {
      const project = runtime.projectRegistry.registerProject({
        name: "demo-project",
        rootPath: projectDir,
        description: "Stage 7 operational scenario target",
      });

      const run = await runtime.multiAgentOrchestrator.startAndRun({
        projectId: project.id,
        objective:
          "Analise a arquitetura de um projeto, identifique problemas e apresente uma proposta de evolução.",
        strategy: "HIERARCHICAL",
        routingMode: "LOCAL_FIRST",
        autonomyLevel: "SUPERVISED",
      });

      runId = run.id;
      workOrderId = run.workOrderId;

      // 1. All 5 HIERARCHICAL specialist roles executed & parallel stage achieved real concurrency >= 2
      expect(run.status).toBe("COMPLETED");
      expect(run.nodes).toHaveLength(5);
      expect(run.nodes.every((n) => n.status === "COMPLETED")).toBe(true);
      expect(maxObservedConcurrency).toBeGreaterThanOrEqual(2);
      expect(executedRoles).toContain("ARCHITECT");
      expect(executedRoles).toContain("RESEARCHER");
      expect(executedRoles).toContain("ANALYST");
      expect(executedRoles).toContain("REVIEWER");
      expect(executedRoles).toContain("COORDINATOR");

      // 2. Controlled handoffs recorded with redaction, untrusted flag & injection checks
      expect(run.handoffs.length).toBeGreaterThanOrEqual(4);
      expect(run.handoffs.every((h) => h.redacted && h.untrustedSource && h.injectionChecked)).toBe(
        true,
      );

      // 3. Independent ReviewVerdict & RunReceipt persisted on real WorkOrder
      expect(run.reviewApproved).toBe(true);
      expect(run.reviewVerdictId).toBeTruthy();
      const details = runtime.handoffLedger.getWorkOrderDetails(workOrderId);
      expect(details).not.toBeNull();
      expect(details?.order.status).toBe("APPROVED");
      expect(details?.receipts).toHaveLength(1);
      expect(details?.verdicts).toHaveLength(1);
      expect(details?.verdicts[0]?.reviewerId).toBe("synapse-agent-reviewer");
      expect(details?.verdicts[0]?.reviewerId).not.toBe(details?.receipts[0]?.actorId);

      // 4. Token & cost accounting aggregated honestly
      expect(run.totalTokens).toBe(5 * 180);
      expect(run.knownCostUsd).toBe(0);
      const usage = runtime.aiResourceAccounting.summarizeUsage({ workOrderId });
      expect(usage.completedRequests).toBe(5);
      expect(usage.totalTokens).toBe(900);
    } finally {
      await runtime.dispose();
    }

    // 5. Restart SynapseRuntime on the same SQLite DB and verify full durability
    const restarted = SynapseRuntime.create({
      workspaceDir,
      agentProvider: controlledLocalProvider,
    });
    try {
      const persistedRun = restarted.multiAgentOrchestrator.getRun(runId);
      expect(persistedRun).not.toBeNull();
      expect(persistedRun?.status).toBe("COMPLETED");
      expect(persistedRun?.workOrderId).toBe(workOrderId);
      expect(persistedRun?.handoffs.length).toBeGreaterThanOrEqual(4);
      const checkpoints = restarted.multiAgentOrchestrator.listCheckpoints(runId);
      expect(checkpoints.filter((c) => c.state === "COMPLETED")).toHaveLength(5);
    } finally {
      await restarted.dispose();
    }
  });

  it("supports SEQUENTIAL, PARALLEL, REVIEW_BASED, and CONSENSUS strategies plus idempotent checkpoint recovery without replaying completed nodes", async () => {
    const workspaceDir = makeTempDir("synapse-s7-strategies-");
    const projectDir = path.join(workspaceDir, "strat-project");
    fs.mkdirSync(projectDir, { recursive: true });

    const callCounts = new Map<string, number>();
    let failAnalystOnce = true;

    const provider: IAgentProvider = {
      id: "ollama",
      displayName: "Strategy Test Provider",
      metadata: {
        id: "ollama",
        displayName: "Strategy Test Provider",
        locality: "local",
        costClass: "free",
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsReasoningState: false,
          maxContextTokens: 64_000,
        },
      },
      isConfigured: () => true,
      async generateInteraction(req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
        const prompt = req.steps
          .filter((s): s is Extract<typeof s, { type: "user_input" }> => s.type === "user_input")
          .flatMap((s) => s.content.map((c) => c.text))
          .join("\n");
        const taskMatch = /Assigned Task: .*?\(([^)]+)\)/.exec(prompt);
        const taskKey = taskMatch?.[1] ?? "unknown";
        callCounts.set(taskKey, (callCounts.get(taskKey) ?? 0) + 1);

        if (taskKey === "analyst-plan" && failAnalystOnce) {
          failAnalystOnce = false;
          throw new Error("Transient analyst failure");
        }

        const isReviewer = req.systemInstruction.includes("(REVIEWER)");
        const text = isReviewer ? "VERDICT: APPROVED\nChecked." : `Output for ${taskKey}`;
        return {
          interactionId: `id-${taskKey}-${callCounts.get(taskKey)}`,
          status: "completed",
          outputText: text,
          toolCalls: [],
          outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
          usage: { inputTokens: 50, outputTokens: 25, thoughtTokens: 0, totalTokens: 75 },
        };
      },
    };

    const runtime = SynapseRuntime.create({
      workspaceDir,
      inMemoryDb: true,
      agentProvider: provider,
    });

    try {
      const project = runtime.projectRegistry.registerProject({
        name: "strat-project",
        rootPath: projectDir,
      });

      // SEQUENTIAL with 0 retries on custom node to force failure -> recoverRun skips already-completed node!
      const failedRun = await runtime.multiAgentOrchestrator.startAndRun({
        projectId: project.id,
        objective: "Evaluate sequential recovery",
        strategy: "SEQUENTIAL",
        routingMode: "LOCAL_FIRST",
        customNodes: [
          {
            key: "step-1-arch",
            title: "Architecture",
            objective: "Analyze structure",
            role: "ARCHITECT",
            maxRetries: 0,
          },
          {
            key: "analyst-plan",
            title: "Analysis",
            objective: "Organize plan",
            role: "ANALYST",
            dependsOn: ["step-1-arch"],
            maxRetries: 0,
          },
          {
            key: "step-3-review",
            title: "Review",
            objective: "Audit plan",
            role: "REVIEWER",
            dependsOn: ["analyst-plan"],
            maxRetries: 0,
          },
        ],
      });

      expect(failedRun.status).toBe("PARTIAL");
      expect(callCounts.get("step-1-arch")).toBe(1);
      expect(callCounts.get("analyst-plan")).toBe(1);

      // Recover: step-1-arch MUST NOT be re-executed; analyst-plan & step-3-review finish cleanly!
      const recovered = await runtime.multiAgentOrchestrator.recoverRun(failedRun.id);
      expect(recovered.status).toBe("COMPLETED");
      expect(callCounts.get("step-1-arch")).toBe(1); // idempotent checkpoint prevented replay!
      expect(callCounts.get("analyst-plan")).toBe(2);
      expect(callCounts.get("step-3-review")).toBe(1);

      // PARALLEL, REVIEW_BASED, and CONSENSUS
      for (const strategy of ["PARALLEL", "REVIEW_BASED", "CONSENSUS"] as const) {
        const res = await runtime.multiAgentOrchestrator.startAndRun({
          projectId: project.id,
          objective: `Verify ${strategy} strategy`,
          strategy,
          routingMode: "LOCAL_FIRST",
        });
        expect(res.status).toBe("COMPLETED");
        expect(res.reviewApproved).toBe(true);
      }
    } finally {
      await runtime.dispose();
    }
  });
});
