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
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Long-Horizon Agent Evaluations (Objective Retention, Crash Recovery, Gap Detection & Human Gates)", () => {
  it("completes a multi-phase technical project report across simulated crash/restart, preserving objective & checkpoints without conflating subtask completion with goal completion", async () => {
    const workspaceDir = makeTempDir("synapse-lh-report-");
    const projectDir = path.join(workspaceDir, "enterprise-service");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "README.md"),
      "# Enterprise Billing Service\nHandles SQLite ledgers and audited webhooks.\n",
    );

    const executedKeys: string[] = [];
    let simulateCrashOnConsolidation = true;
    let rejectFirstReviewForGap = true;

    const createProvider = (): IAgentProvider => ({
      id: "ollama",
      displayName: "Long-Horizon Local Provider",
      metadata: {
        id: "ollama",
        displayName: "Long-Horizon Local Provider",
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
        const sys = req.systemInstruction;
        const prompt = req.steps
          .filter((s): s is Extract<typeof s, { type: "user_input" }> => s.type === "user_input")
          .flatMap((s) => s.content.map((c) => c.text))
          .join("\n");

        if (sys.includes("(ARCHITECT)")) {
          executedKeys.push("ARCHITECT");
          return {
            interactionId: "lh-arch",
            status: "completed",
            outputText:
              "Architecture audit: modular SQLite ledger boundary verified; webhook retries need jitter.",
            toolCalls: [],
            outputSteps: [],
            usage: { inputTokens: 90, outputTokens: 40, thoughtTokens: 0, totalTokens: 130 },
          };
        }
        if (sys.includes("(RESEARCHER)")) {
          executedKeys.push("RESEARCHER");
          return {
            interactionId: "lh-res",
            status: "completed",
            outputText:
              "Research grounding [S1]: RFC 9110 Retry-After and idempotency keys prevent duplicate billing.",
            toolCalls: [],
            outputSteps: [],
            usage: { inputTokens: 85, outputTokens: 45, thoughtTokens: 0, totalTokens: 130 },
          };
        }
        if (sys.includes("(ANALYST)")) {
          executedKeys.push("ANALYST");
          return {
            interactionId: "lh-ana",
            status: "completed",
            outputText:
              "Gap analysis: P1 webhook idempotency key missing; P2 retry jitter required.",
            toolCalls: [],
            outputSteps: [],
            usage: { inputTokens: 100, outputTokens: 50, thoughtTokens: 0, totalTokens: 150 },
          };
        }
        if (sys.includes("(COORDINATOR)")) {
          executedKeys.push("COORDINATOR");
          if (simulateCrashOnConsolidation) {
            throw new AgentProviderError("Simulated mid-horizon crash during consolidation", {
              details: {
                providerId: "ollama",
                normalizedCode: "PROVIDER_UNAVAILABLE",
                retryable: false,
              },
            });
          }
          // Confirm Coordinator received upstream Architect, Researcher, and Analyst evidence
          expect(prompt).toContain("SQLite ledger");
          expect(prompt).toContain("RFC 9110");
          expect(prompt).toContain("P1 webhook idempotency");
          return {
            interactionId: "lh-coord",
            status: "completed",
            outputText:
              "Final Technical Report (Enterprise Billing Service): Sources verified ([S1]), P1/P2 gaps prioritized with remediation roadmap.",
            toolCalls: [],
            outputSteps: [],
            usage: { inputTokens: 140, outputTokens: 70, thoughtTokens: 0, totalTokens: 210 },
          };
        }
        if (sys.includes("(REVIEWER)")) {
          executedKeys.push("REVIEWER");
          if (rejectFirstReviewForGap) {
            rejectFirstReviewForGap = false;
            return {
              interactionId: "lh-rev-1",
              status: "completed",
              outputText:
                "VERDICT: CHANGES_REQUESTED\nMissing rollback validation criterion in report.",
              toolCalls: [],
              outputSteps: [],
              usage: { inputTokens: 110, outputTokens: 35, thoughtTokens: 0, totalTokens: 145 },
            };
          }
          return {
            interactionId: "lh-rev-2",
            status: "completed",
            outputText:
              "VERDICT: APPROVED\nConsolidated technical report verified against all acceptance criteria.",
            toolCalls: [],
            outputSteps: [],
            usage: { inputTokens: 110, outputTokens: 35, thoughtTokens: 0, totalTokens: 145 },
          };
        }

        return {
          interactionId: "lh-default",
          status: "completed",
          outputText: "ok",
          toolCalls: [],
          outputSteps: [],
          usage: { inputTokens: 20, outputTokens: 10, thoughtTokens: 0, totalTokens: 30 },
        };
      },
    });

    let runId = "";
    let projectId = "";

    // Phase 1: Start long-horizon report; crashes at Coordinator after Architect, Researcher, and Analyst succeed
    const rt1 = SynapseRuntime.create({ workspaceDir, agentProvider: createProvider() });
    try {
      const project = rt1.projectRegistry.registerProject({
        name: "enterprise-service",
        rootPath: projectDir,
      });
      projectId = project.id;

      rt1.memoryStore.record({
        projectId: project.id,
        category: "TECHNICAL_DECISIONS",
        title: "Billing Service SLA",
        content: "Zero duplicate webhook charges permitted; SQLite WAL required.",
        origin: "USER_PROVIDED",
        sourceRef: "README.md",
      });

      const crashed = await rt1.multiAgentOrchestrator.startAndRun({
        projectId: project.id,
        objective:
          "Produce a comprehensive technical architecture report identifying gaps and remediation roadmap",
        strategy: "HIERARCHICAL",
        routingMode: "LOCAL_FIRST",
      });
      runId = crashed.id;
      expect(crashed.status).toBe("PARTIAL");
      expect(crashed.nodes.filter((n) => n.status === "COMPLETED")).toHaveLength(3);
    } finally {
      rt1.close();
    }

    // Phase 2: Simulated process restart -> recover from SQLite checkpoints -> Reviewer requests changes (proving subtask completion != goal completion!)
    simulateCrashOnConsolidation = false;
    const rt2 = SynapseRuntime.create({ workspaceDir, agentProvider: createProvider() });
    try {
      const afterRestart = await rt2.multiAgentOrchestrator.recoverRun(runId);
      // All 5 nodes executed, BUT Reviewer flagged a gap -> status MUST stay IN_REVIEW (NOT COMPLETED!)
      expect(afterRestart.status).toBe("IN_REVIEW");
      expect(afterRestart.reviewApproved).toBe(false);
      // Completed Phase 1 nodes (Architect, Researcher, Analyst) were NOT re-executed
      expect(executedKeys.filter((k) => k === "ARCHITECT")).toHaveLength(1);
      expect(executedKeys.filter((k) => k === "RESEARCHER")).toHaveLength(1);
      expect(executedKeys.filter((k) => k === "ANALYST")).toHaveLength(1);

      // Phase 3: Re-run revised objective incorporating Reviewer feedback -> Reviewer approves -> COMPLETED
      const revised = await rt2.multiAgentOrchestrator.startAndRun({
        projectId,
        objective:
          "Produce revised technical architecture report including rollback validation criterion and remediation roadmap",
        strategy: "HIERARCHICAL",
        routingMode: "LOCAL_FIRST",
      });
      expect(revised.status).toBe("COMPLETED");
      expect(revised.reviewApproved).toBe(true);
      expect(revised.finalSummary).toContain("Final Technical Report");
    } finally {
      rt2.close();
    }
  });

  it("executes a governed software refactoring long-horizon scenario requiring explicit human approval before proceeding", async () => {
    const workspaceDir = makeTempDir("synapse-lh-refactor-");
    const projectDir = path.join(workspaceDir, "refactor-repo");
    fs.mkdirSync(projectDir, { recursive: true });

    const provider: IAgentProvider = {
      id: "ollama",
      displayName: "Refactor Local Provider",
      metadata: {
        id: "ollama",
        displayName: "Refactor Local Provider",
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
        const isReviewer = req.systemInstruction.includes("(REVIEWER)");
        const text = isReviewer
          ? "VERDICT: APPROVED\nRefactoring plan verified safe after human approval."
          : "Scoped refactoring plan prepared with rollback steps.";
        return {
          interactionId: `ref-${Date.now()}`,
          status: "completed",
          outputText: text,
          toolCalls: [],
          outputSteps: [],
          usage: { inputTokens: 60, outputTokens: 30, thoughtTokens: 0, totalTokens: 90 },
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
        name: "refactor-repo",
        rootPath: projectDir,
      });

      const waiting = await runtime.multiAgentOrchestrator.startAndRun({
        projectId: project.id,
        objective: "Refactor authentication middleware and modify route guards safely",
        strategy: "REVIEW_BASED",
        autonomyLevel: "SUPERVISED",
        routingMode: "LOCAL_FIRST",
      });
      expect(waiting.status).toBe("WAITING_APPROVAL");

      const approvalId = waiting.nodes.find((n) => n.status === "WAITING_APPROVAL")?.approvalId;
      expect(approvalId).toBeTruthy();

      // Verified HUMAN approves the mutating step
      runtime.approvalCenter.decide({
        approvalId: approvalId as string,
        decision: "APPROVED",
        decidedBy: "human-owner",
        note: "Approved scoped refactor plan",
      });

      // Resumes cleanly, consumes single-use approval, runs Developer + Reviewer, and escalates HIGH WorkOrder to human closure
      const resumed = await runtime.multiAgentOrchestrator.recoverRun(waiting.id);
      expect(resumed.nodes.every((n) => n.status === "COMPLETED")).toBe(true);
      // HIGH-risk WorkOrder remains escalated for final human approval (non-HUMAN Reviewer cannot auto-approve HIGH WorkOrder)
      expect(resumed.status).toBe("IN_REVIEW");
      expect(runtime.handoffLedger.getWorkOrder(resumed.workOrderId)?.status).toBe(
        "ESCALATED_TO_HUMAN",
      );
    } finally {
      runtime.close();
    }
  });
});
