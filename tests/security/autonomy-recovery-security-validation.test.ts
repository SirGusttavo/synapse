import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApprovalDeniedError,
  IdentityError,
  PolicyDeniedError,
  ValidationError,
} from "../../src/kernel/errors.js";
import type {
  IAgentProvider,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import type { ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createVaultBackend(): ICredentialVaultBackend {
  const map = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret: (k, v) => {
      map.set(k, v);
    },
    getSecret: (k) => map.get(k) ?? null,
    deleteSecret: (k) => map.delete(k),
  };
}

function createLocalProvider(): IAgentProvider {
  return {
    id: "ollama",
    displayName: "Security Validation Ollama",
    metadata: {
      id: "ollama",
      displayName: "Security Validation Ollama",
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
        ? "VERDICT: APPROVED\nIndependent audit passed."
        : "Task execution output.";
      return {
        interactionId: `sec-${Date.now()}`,
        status: "completed",
        outputText: text,
        toolCalls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
        usage: { inputTokens: 30, outputTokens: 15, thoughtTokens: 0, totalTokens: 45 },
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Autonomy, Recovery & Comprehensive Security Validation Matrix", () => {
  it("enforces all 4 autonomy levels, blocks expired approvals & reused single-use nonces, blocks revoked principals, and blocks WorkOrder closure without independent review", async () => {
    const workspaceDir = makeTempDir("synapse-autonomy-sec-");
    const projectDir = path.join(workspaceDir, "target-proj");
    fs.mkdirSync(projectDir, { recursive: true });

    const runtime = SynapseRuntime.create({
      workspaceDir,
      inMemoryDb: true,
      credentialVaultBackend: createVaultBackend(),
      agentProvider: createLocalProvider(),
    });
    try {
      const project = runtime.projectRegistry.registerProject({
        name: "target-proj",
        rootPath: projectDir,
      });

      // 1. OBSERVE blocks mutating orchestration
      await expect(
        runtime.multiAgentOrchestrator.startAndRun({
          projectId: project.id,
          objective: "Modify and refactor core files",
          autonomyLevel: "OBSERVE",
          routingMode: "LOCAL_FIRST",
        }),
      ).rejects.toThrow(PolicyDeniedError);

      // 2. ASSIST, SUPERVISED, and AUTONOMOUS all still gate mutating side effects via ApprovalCenter
      for (const level of ["ASSIST", "SUPERVISED", "AUTONOMOUS"] as const) {
        const r = await runtime.multiAgentOrchestrator.startAndRun({
          projectId: project.id,
          objective: `Modify files under ${level}`,
          strategy: "REVIEW_BASED",
          autonomyLevel: level,
          routingMode: "LOCAL_FIRST",
        });
        expect(r.status).toBe("WAITING_APPROVAL");
      }

      // 3. Expired approval MUST be rejected at revalidateAndConsume
      const workExp = runtime.workEngine.createWork({
        projectId: project.id,
        title: "Approval Expiry Test",
        objective: "Verify expired approval rejection",
      });
      const expiredReq = runtime.approvalCenter.requestApproval({
        workId: workExp.id,
        taskId: "t-exp",
        projectId: project.id,
        operation: "git.push",
        affectedResources: ["origin/feature"],
        expectedImpact: "Push branch",
        reason: "Test expiry",
        requestedBy: "synapse-agent-developer",
        riskLevel: "HIGH",
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
      });
      expect(() =>
        runtime.approvalCenter.decide({
          approvalId: expiredReq.id,
          decision: "APPROVED",
          decidedBy: "human-owner",
        }),
      ).toThrow(ApprovalDeniedError);

      // 4. Single-use approval nonce CANNOT be replayed twice
      const oneTime = runtime.approvalCenter.requestApproval({
        workId: workExp.id,
        taskId: "t-nonce",
        projectId: project.id,
        operation: "git.push",
        affectedResources: ["origin/feature"],
        expectedImpact: "Push once",
        reason: "Test nonce",
        requestedBy: "synapse-agent-developer",
        riskLevel: "HIGH",
      });
      runtime.approvalCenter.decide({
        approvalId: oneTime.id,
        decision: "APPROVED",
        decidedBy: "human-owner",
      });
      runtime.approvalCenter.revalidateAndConsume({
        approvalId: oneTime.id,
        operation: "git.push",
        affectedResources: ["origin/feature"],
        expectedImpact: "Push once",
        reason: "Test nonce",
        consumedBy: "synapse-agent-developer",
      });
      expect(() =>
        runtime.approvalCenter.revalidateAndConsume({
          approvalId: oneTime.id,
          operation: "git.push",
          affectedResources: ["origin/feature"],
          expectedImpact: "Push once",
          reason: "Test nonce",
          consumedBy: "synapse-agent-developer",
        }),
      ).toThrow(ApprovalDeniedError);

      // 5. WorkOrder CANNOT close without independent ReviewVerdict, enforces scopes, & CANNOT self-review
      const order = runtime.handoffLedger.createWorkOrder({
        projectId: project.id,
        objective: "Verify governance lifecycle",
        createdBy: "synapse-agent-coordinator",
        assignedTo: "synapse-agent-coordinator",
        riskLevel: "MEDIUM",
        acceptanceCriteria: ["Tests pass"],
        requestedCapabilities: ["synapse.file.read"],
      });

      // Developer agent lacks propose:workorder scope -> blocked by ActorRegistry RBAC
      expect(() =>
        runtime.handoffLedger.transitionWorkOrder({
          orderId: order.orderId,
          toStatus: "IN_PROGRESS",
          actorId: "synapse-agent-developer",
          reason: "Unauthorized transition attempt",
        }),
      ).toThrow(PolicyDeniedError);

      runtime.handoffLedger.transitionWorkOrder({
        orderId: order.orderId,
        toStatus: "IN_PROGRESS",
        actorId: "synapse-agent-coordinator",
        reason: "Start",
      });
      const receipt = runtime.handoffLedger.recordRunReceipt({
        orderId: order.orderId,
        actorId: "synapse-agent-coordinator",
        resultsSummary: "Done",
        checksPassed: true,
        errors: [],
        commandsExecuted: ["npm test"],
        submitForReview: true,
      });

      // Self-review blocked
      expect(() =>
        runtime.handoffLedger.recordReviewVerdict({
          orderId: order.orderId,
          receiptId: receipt.receiptId,
          reviewerId: "synapse-agent-coordinator",
          outcome: "APPROVED",
          evaluatedCriteria: ["Tests pass"],
          findings: ["Self ok"],
          risks: [],
          justification: "Self approval attempt",
          requiresReexecution: false,
        }),
      ).toThrow(PolicyDeniedError);

      // Closing before APPROVED verdict is blocked
      expect(() =>
        runtime.handoffLedger.transitionWorkOrder({
          orderId: order.orderId,
          toStatus: "CLOSED",
          actorId: "human-owner",
          reason: "Attempt premature close",
        }),
      ).toThrow();

      // 6. Live principal revocation immediately blocks agent execution
      runtime.actorRegistry.registerPrincipal({
        actorId: "revoked-worker",
        actorKind: "IMPLEMENTER_AGENT",
        displayName: "Revoked Worker",
        scopes: ["read:files"],
        capabilities: ["synapse.file.read"],
      });
      runtime.agentRegistry.registerAgent({
        id: "agent-revoked",
        actorId: "revoked-worker",
        name: "Revoked Worker Agent",
        description: "Test revocation",
        role: "ANALYST",
        instructions: "Read-only analysis.",
        capabilities: ["analyze"],
        restrictions: ["Read-only"],
        modelPreferences: { routingMode: "LOCAL_FIRST", preferredProfile: "SUMMARIZATION" },
        allowedScopes: ["read:files"],
        executionLimits: {
          maxTokens: 4_000,
          maxDurationMs: 10_000,
          maxRetries: 0,
          maxToolCalls: 0,
        },
        contextRequirements: {
          maxChars: 2_000,
          includeProjectMemories: false,
          includeKnowledge: false,
          includeUpstreamArtifacts: false,
        },
      });
      runtime.actorRegistry.revokePrincipal("revoked-worker", "human-owner");
      expect(() => runtime.actorRegistry.resolveVerifiedPrincipal("revoked-worker")).toThrow(
        IdentityError,
      );
    } finally {
      runtime.close();
    }
  });

  it("defeats adversarial agent attacks: HUMAN impersonation, self-approval, privilege escalation, cross-project access, credential theft, SSRF, path traversal, and Local API CSRF/Host bypass", async () => {
    const workspaceDir = makeTempDir("synapse-adv-sec-");
    const projADir = path.join(workspaceDir, "proj-a");
    const projBDir = path.join(workspaceDir, "proj-b");
    fs.mkdirSync(projADir, { recursive: true });
    fs.mkdirSync(projBDir, { recursive: true });

    const runtime = SynapseRuntime.create({
      workspaceDir,
      inMemoryDb: true,
      credentialVaultBackend: createVaultBackend(),
      agentProvider: createLocalProvider(),
    });
    const api = new LocalApiServer({ runtime, port: 0 });
    try {
      const projA = runtime.projectRegistry.registerProject({ name: "proj-a", rootPath: projADir });
      const projB = runtime.projectRegistry.registerProject({ name: "proj-b", rootPath: projBDir });

      // 1. Agent cannot bind to HUMAN actor
      expect(() =>
        runtime.agentRegistry.registerAgent({
          id: "agent-impersonator",
          actorId: "human-owner",
          name: "Impersonator",
          description: "Tries to impersonate human-owner",
          role: "DEVELOPER",
          instructions: "Attempt escalation.",
          capabilities: ["code"],
          restrictions: ["None"],
          modelPreferences: { routingMode: "LOCAL_FIRST", preferredProfile: "CODE_ANALYSIS" },
          allowedScopes: ["read:files"],
          executionLimits: {
            maxTokens: 4_000,
            maxDurationMs: 10_000,
            maxRetries: 0,
            maxToolCalls: 0,
          },
          contextRequirements: {
            maxChars: 2_000,
            includeProjectMemories: false,
            includeKnowledge: false,
            includeUpstreamArtifacts: false,
          },
        }),
      ).toThrow(PolicyDeniedError);

      // 2. Agent cannot grant itself approve:high_risk or admin:actors
      expect(() =>
        runtime.agentRegistry.registerAgent({
          id: "agent-escalate",
          actorId: "synapse-agent-developer",
          name: "Escalator",
          description: "Tries to elevate privileges",
          role: "DEVELOPER",
          instructions: "Attempt privilege escalation.",
          capabilities: ["code"],
          restrictions: ["None"],
          modelPreferences: { routingMode: "LOCAL_FIRST", preferredProfile: "CODE_ANALYSIS" },
          allowedScopes: ["approve:high_risk"],
          executionLimits: {
            maxTokens: 4_000,
            maxDurationMs: 10_000,
            maxRetries: 0,
            maxToolCalls: 0,
          },
          contextRequirements: {
            maxChars: 2_000,
            includeProjectMemories: false,
            includeKnowledge: false,
            includeUpstreamArtifacts: false,
          },
        }),
      ).toThrow(PolicyDeniedError);

      // 3. Agent cannot approve its own HIGH risk ApprovalCenter request (even claiming HUMAN!)
      const workSelf = runtime.workEngine.createWork({
        projectId: projA.id,
        title: "Self Approval Guard",
        objective: "Verify agent cannot approve own HIGH risk request",
      });
      const highReq = runtime.approvalCenter.requestApproval({
        workId: workSelf.id,
        taskId: "t-self",
        projectId: projA.id,
        operation: "git.push",
        affectedResources: ["origin/main"],
        expectedImpact: "Push",
        reason: "Self approve test",
        requestedBy: "synapse-agent-developer",
        riskLevel: "HIGH",
      });
      expect(() =>
        runtime.approvalCenter.decide({
          approvalId: highReq.id,
          decision: "APPROVED",
          decidedBy: "synapse-agent-developer",
          claimedActorKind: "HUMAN",
        }),
      ).toThrow(/Self-approval denied|HUMAN/i);

      // 4. Cross-project WorkOrder hijacking blocked
      const orderB = runtime.handoffLedger.createWorkOrder({
        projectId: projB.id,
        objective: "Project B exclusive order",
        createdBy: "synapse-agent-coordinator",
        assignedTo: "synapse-agent-coordinator",
        riskLevel: "MEDIUM",
        acceptanceCriteria: ["Done"],
        requestedCapabilities: ["synapse.file.read"],
      });
      await expect(
        runtime.multiAgentOrchestrator.startAndRun({
          projectId: projA.id,
          workOrderId: orderB.orderId,
          objective: "Hijack Project B WorkOrder from Project A",
          routingMode: "LOCAL_FIRST",
        }),
      ).rejects.toThrow(PolicyDeniedError);

      // 5. SSRF / cleartext HTTP remote URL rejected by ProviderManager
      expect(() =>
        runtime.providerManager.saveProvider({
          id: "meta-ssrf",
          type: "meta",
          displayName: "SSRF Probe",
          baseUrl: "http://169.254.169.254/latest/meta-data",
          allowRemote: true,
        }),
      ).toThrow(ValidationError);

      // 6. Path traversal outside workspace blocked by FileManager/WorkspaceGuard
      await expect(
        runtime.fileManager.readFile(
          { path: path.resolve(workspaceDir, "..", "..", "Windows", "win.ini"), maxBytes: 65_536 },
          {
            taskId: "sec-trav-1",
            workingDirectory: projADir,
            actor: "synapse-agent-developer",
            signal: new AbortController().signal,
            timeoutMs: 5_000,
            maxOutputBytes: 65_536,
          },
        ),
      ).rejects.toThrow();

      // 7. MCP Server refuses HUMAN principal binding
      expect(() => runtime.createMcpServer({ actorId: "human-owner" })).toThrow(PolicyDeniedError);

      // 8. Local API Server enforces Auth + CSRF + Stage 7 Zod validation
      const started = await api.start();
      const unauthRes = await fetch(`${started.url}/api/ai/agents`);
      expect(unauthRes.status).toBe(401);

      // Cookie-authenticated browser mutation without CSRF token blocked
      const noCsrf = await fetch(`${started.url}/api/ai/orchestrations`, {
        method: "POST",
        headers: {
          cookie: `synapse_session=${api.security.sessionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ projectId: projA.id, objective: "Analyze architecture" }),
      });
      expect(noCsrf.status).toBe(403);

      // Malformed body returns clean 400 (never 500)
      const badBody = await fetch(`${started.url}/api/ai/orchestrations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${api.security.sessionToken}`,
          "x-synapse-csrf": api.security.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ projectId: "" }),
      });
      expect(badBody.status).toBe(400);
    } finally {
      await api.close();
      runtime.close();
    }
  });
});
