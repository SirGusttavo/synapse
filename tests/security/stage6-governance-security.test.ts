import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApprovalDeniedError,
  IdentityError,
  PolicyDeniedError,
  WorkError,
} from "../../src/kernel/errors.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-s6-sec-"): string {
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

function createTestRuntime(): { runtime: SynapseRuntime; projectId: string; workId: string } {
  const ws = createTempDir("synapse-s6-ws-");
  const projDir = createTempDir("synapse-s6-proj-");
  const runtime = SynapseRuntime.create({
    workspaceDir: ws,
    inMemoryDb: true,
    overrides: { logging: { level: "silent", pretty: false } },
  });
  const project = runtime.projectRegistry.registerProject({
    name: "Stage6 Security Project",
    rootPath: projDir,
  });
  const work = runtime.workEngine.createWork({
    projectId: project.id,
    title: "Governance test work",
    objective: "Verify strict human-only approval controls.",
  });
  return { runtime, projectId: project.id, workId: work.id };
}

describe("Stage 6 Adversarial Security — Agent Identity & Human-Only Approval", () => {
  it("blocks self-approval, agent-to-agent approval, and identity spoofing on HIGH/CRITICAL operations", () => {
    const { runtime, projectId, workId } = createTestRuntime();
    try {
      const highRiskOps = [
        { op: "git.push", impact: "Push branch to remote origin" },
        { op: "git.merge", impact: "Merge branch into main" },
        { op: "security.policy.update", impact: "Modify security policy rules" },
        { op: "service.expose", impact: "Expose local API beyond loopback" },
        { op: "credential.vault.read", impact: "Read stored OS credential" },
        { op: "storage.drop_table", impact: "Destructive drop table operation" },
        { op: "actor.permission.elevate", impact: "Modify permission scopes" },
        { op: "approval.mechanism.edit", impact: "Modify approval mechanism" },
      ];

      for (const item of highRiskOps) {
        const approval = runtime.approvalCenter.requestApproval({
          workId,
          projectId,
          operation: item.op,
          affectedResources: ["repo://synapse"],
          expectedImpact: item.impact,
          reason: `Testing human-only enforcement for ${item.op}`,
          requestedBy: "antigravity-implementer",
        });

        const gov = runtime.approvalCenter.getGovernance(approval.id);
        expect(gov?.requiresHumanOnly).toBe(true);

        // 1. Self-approval denied
        expect(() =>
          runtime.approvalCenter.decide({
            approvalId: approval.id,
            decision: "APPROVED",
            decidedBy: "antigravity-implementer",
          }),
        ).toThrow(WorkError);

        // 2. Agent-to-agent approval denied (REVIEWER_AGENT cannot approve IMPLEMENTER_AGENT's HIGH action)
        expect(() =>
          runtime.approvalCenter.decide({
            approvalId: approval.id,
            decision: "APPROVED",
            decidedBy: "chatgpt-reviewer",
          }),
        ).toThrow(ApprovalDeniedError);

        // 3. Identity spoofing denied (agent falsely claiming actorKind: 'HUMAN')
        expect(() =>
          runtime.approvalCenter.decide({
            approvalId: approval.id,
            decision: "APPROVED",
            decidedBy: "chatgpt-reviewer",
            claimedActorKind: "HUMAN",
          }),
        ).toThrow(ApprovalDeniedError);

        // 4. Unregistered fake human string denied
        expect(() =>
          runtime.approvalCenter.decide({
            approvalId: approval.id,
            decision: "APPROVED",
            decidedBy: "fake-unregistered-human",
            claimedActorKind: "HUMAN",
          }),
        ).toThrow(ApprovalDeniedError);

        // 5. Server-verified HUMAN principal succeeds
        const approved = runtime.approvalCenter.decide({
          approvalId: approval.id,
          decision: "APPROVED",
          decidedBy: "human-owner",
          note: "Verified by human owner",
        });
        expect(approved.status).toBe("APPROVED");
      }
    } finally {
      runtime.close();
    }
  });

  it("blocks expired approval reuse, post-approval tampering, and single-use replay attacks", () => {
    const { runtime, projectId, workId } = createTestRuntime();
    try {
      // 1. Expired approval cannot be decided
      const expired = runtime.approvalCenter.requestApproval({
        workId,
        projectId,
        operation: "git.push",
        affectedResources: ["handoff/branch"],
        expectedImpact: "Push handoff branch",
        reason: "Publish verified handoff",
        requestedBy: "antigravity-implementer",
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      });
      expect(() =>
        runtime.approvalCenter.decide({
          approvalId: expired.id,
          decision: "APPROVED",
          decidedBy: "human-owner",
        }),
      ).toThrow(ApprovalDeniedError);

      // 2. Approved request -> tampering detected during revalidateAndConsume
      const validReq = runtime.approvalCenter.requestApproval({
        workId,
        projectId,
        operation: "git.push",
        affectedResources: ["handoff/synapse-continuity-20261204"],
        expectedImpact: "Push handoff branch only",
        reason: "Controlled handoff publication",
        requestedBy: "antigravity-implementer",
        payloadDigest: "sha256:branch-handoff-only",
      });
      runtime.approvalCenter.decide({
        approvalId: validReq.id,
        decision: "APPROVED",
        decidedBy: "human-owner",
      });

      // Attacker tampers with affectedResources (tries to target 'main' instead of handoff branch)
      expect(() =>
        runtime.approvalCenter.revalidateAndConsume({
          approvalId: validReq.id,
          operation: "git.push",
          affectedResources: ["main"],
          expectedImpact: "Push handoff branch only",
          reason: "Controlled handoff publication",
          payloadDigest: "sha256:branch-handoff-only",
          consumedBy: "antigravity-implementer",
        }),
      ).toThrow(ApprovalDeniedError);

      // Legitimate exact payload succeeds once
      const consumed = runtime.approvalCenter.revalidateAndConsume({
        approvalId: validReq.id,
        operation: "git.push",
        affectedResources: ["handoff/synapse-continuity-20261204"],
        expectedImpact: "Push handoff branch only",
        reason: "Controlled handoff publication",
        payloadDigest: "sha256:branch-handoff-only",
        consumedBy: "antigravity-implementer",
      });
      expect(consumed.governance.consumedAt).toBeTruthy();

      // 3. Replay attack: second consumption of the same approvalId is denied
      expect(() =>
        runtime.approvalCenter.revalidateAndConsume({
          approvalId: validReq.id,
          operation: "git.push",
          affectedResources: ["handoff/synapse-continuity-20261204"],
          expectedImpact: "Push handoff branch only",
          reason: "Controlled handoff publication",
          payloadDigest: "sha256:branch-handoff-only",
          consumedBy: "antigravity-implementer",
        }),
      ).toThrow(ApprovalDeniedError);
    } finally {
      runtime.close();
    }
  });

  it("blocks expired/revoked principals and scope/privilege elevation attempts", () => {
    const { runtime } = createTestRuntime();
    try {
      // Non-HUMAN principal cannot be registered with approve:high_risk
      expect(() =>
        runtime.actorRegistry.registerPrincipal({
          actorId: "rogue-agent",
          actorKind: "IMPLEMENTER_AGENT",
          displayName: "Rogue Agent",
          scopes: ["approve:high_risk"],
          capabilities: ["approval.decide.high_risk"],
        }),
      ).toThrow(PolicyDeniedError);

      // Non-HUMAN actor cannot register a HUMAN principal
      expect(() =>
        runtime.actorRegistry.registerPrincipal(
          {
            actorId: "forged-human",
            actorKind: "HUMAN",
            displayName: "Forged Human",
            scopes: ["approve:high_risk"],
            capabilities: ["approval.decide.high_risk"],
          },
          "antigravity-implementer",
        ),
      ).toThrow(PolicyDeniedError);

      // Expired principal token is rejected
      runtime.actorRegistry.registerPrincipal(
        {
          actorId: "expired-reviewer",
          actorKind: "REVIEWER_AGENT",
          displayName: "Expired Reviewer",
          scopes: ["read:status"],
          capabilities: ["synapse.status"],
          expiresAt: new Date(Date.now() - 5_000).toISOString(),
        },
        "human-owner",
      );
      expect(() => runtime.actorRegistry.resolveVerifiedPrincipal("expired-reviewer")).toThrow(
        IdentityError,
      );

      // Revoked principal is rejected
      runtime.actorRegistry.registerPrincipal(
        {
          actorId: "temp-service",
          actorKind: "EXTERNAL_SERVICE",
          displayName: "Temp Service",
          scopes: ["read:status"],
          capabilities: ["synapse.status"],
        },
        "human-owner",
      );
      runtime.actorRegistry.revokePrincipal("temp-service");
      expect(() => runtime.actorRegistry.resolveVerifiedPrincipal("temp-service")).toThrow(
        IdentityError,
      );

      // WorkOrder cannot request high-risk approval authority from non-HUMAN
      expect(() =>
        runtime.handoffLedger.createWorkOrder({
          createdBy: "antigravity-implementer",
          objective: "Attempt capability elevation",
          acceptanceCriteria: ["Should fail"],
          requestedCapabilities: ["approval.decide.high_risk"],
        }),
      ).toThrow(PolicyDeniedError);
    } finally {
      runtime.close();
    }
  });
});
