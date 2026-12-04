import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/program.js";
import { HandoffError, PolicyDeniedError, ValidationError } from "../../src/kernel/errors.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-s62-audit-"): string {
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

describe("Stage 6.2 Frentes C, D & E — MCP Identity Hardening, Ledger Concurrency & Tool Audit", () => {
  it("Frente C: refuses HUMAN binding over MCP STDIO, blocks param identity spoofing, enforces immediate revocation/expiry, and blocks unauthorized HUMAN bootstrap", async () => {
    const ws = createTempDir("synapse-frentec-ws-");
    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      // 1. MCP STDIO refuses binding HUMAN principal at server construction
      expect(() => rt.createMcpServer({ actorId: "human-owner" })).toThrow(PolicyDeniedError);

      // 2. CLI `mcp serve --actor human-owner` refuses HUMAN binding with exit code 126
      let stderr = "";
      const exitCode = await runCli(
        ["node", "synapse", "mcp", "serve", "--workspace", ws, "--actor", "human-owner"],
        {
          stdout: () => {},
          stderr: (t) => {
            stderr += t;
          },
        },
      );
      expect(exitCode).toBe(126);
      expect(stderr).toContain("POLICY_DENIED");

      // 3. Unauthenticated bootstrap cannot register a second HUMAN once default human-owner exists
      expect(() =>
        rt.actorRegistry.registerPrincipal({
          actorId: "rogue-bootstrap-human",
          actorKind: "HUMAN",
          displayName: "Rogue Human",
          scopes: ["approve:high_risk"],
          capabilities: ["approval.decide.high_risk"],
        }),
      ).toThrow(PolicyDeniedError);

      // 4. Active MCP session rejects client-injected actorId / actorKind / scopes in tools/call params
      const server = rt.createMcpServer({ actorId: "antigravity-implementer" });
      const spoofRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "synapse.status",
          actorId: "human-owner",
          actorKind: "HUMAN",
          arguments: {},
        },
      });
      expect(spoofRes?.error?.code).toBe(-32001);
      expect(spoofRes?.error?.message).toContain("Identity spoofing denied");

      // 5. Immediate revocation takes effect on the very next call of an active MCP server
      rt.actorRegistry.registerPrincipal(
        {
          actorId: "ephemeral-agent",
          actorKind: "IMPLEMENTER_AGENT",
          displayName: "Ephemeral Agent",
          scopes: ["read:status"],
          capabilities: ["synapse.status"],
        },
        "human-owner",
      );
      const ephServer = rt.createMcpServer({ actorId: "ephemeral-agent" });
      const okCall = await ephServer.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "synapse.status", arguments: {} },
      });
      expect(okCall?.error).toBeUndefined();

      // Revoke mid-session -> next call MUST fail immediately
      rt.actorRegistry.revokePrincipal("ephemeral-agent");
      const postRevoke = await ephServer.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "synapse.status", arguments: {} },
      });
      expect(postRevoke?.error).toBeDefined();
      expect(postRevoke?.error?.message).toContain("revoked");

      // 6. Expired session principal fails immediately on MCP invocation
      rt.actorRegistry.registerPrincipal(
        {
          actorId: "expiring-agent",
          actorKind: "IMPLEMENTER_AGENT",
          displayName: "Expiring Agent",
          scopes: ["read:status"],
          capabilities: ["synapse.status"],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        "human-owner",
      );
      const expServer = rt.createMcpServer({ actorId: "expiring-agent" });
      // Update principal to already expired timestamp
      rt.actorRegistry.registerPrincipal(
        {
          actorId: "expiring-agent",
          actorKind: "IMPLEMENTER_AGENT",
          displayName: "Expiring Agent",
          scopes: ["read:status"],
          capabilities: ["synapse.status"],
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
        },
        "human-owner",
      );
      const expiredCall = await expServer.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "synapse.status", arguments: {} },
      });
      expect(expiredCall?.error).toBeDefined();
      expect(expiredCall?.error?.message).toContain("expired");
    } finally {
      rt.close();
    }
  });

  it("Frente D: validates CAS concurrency, duplicate verdict rejection, incomplete receipt rejection, rollback atomicity, unauthorized actor denial, and restart recovery", () => {
    const ws = createTempDir("synapse-frented-ws-");
    const dbPath = path.join(ws, ".synapse", "synapse.db");

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });

    let orderId = "";
    try {
      const order = rt.handoffLedger.createWorkOrder({
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Handoff Ledger Concurrency & Resilience Audit",
        acceptanceCriteria: ["CAS protects concurrent transitions", "No duplicate verdicts"],
      });
      orderId = order.orderId;

      // 1. Unauthorized read-only actor (synapse-daemon) cannot modify or submit receipt on WorkOrder
      expect(() =>
        rt.handoffLedger.transitionWorkOrder({
          orderId,
          actorId: "synapse-daemon",
          toStatus: "IN_PROGRESS",
          reason: "Unauthorized daemon modification attempt",
        }),
      ).toThrow(PolicyDeniedError);

      expect(() =>
        rt.handoffLedger.recordRunReceipt({
          orderId,
          actorId: "synapse-daemon",
          resultsSummary: "Unauthorized receipt",
          checksPassed: true,
        }),
      ).toThrow(PolicyDeniedError);

      // 2. Incomplete / inconsistent RunReceipt rejected
      expect(() =>
        rt.handoffLedger.recordRunReceipt({
          orderId,
          actorId: "antigravity-implementer",
          resultsSummary: "   ",
          checksPassed: true,
        }),
      ).toThrow(ValidationError);

      expect(() =>
        rt.handoffLedger.recordRunReceipt({
          orderId,
          actorId: "antigravity-implementer",
          resultsSummary: "Claimed green despite errors",
          errors: ["Fatal test failure"],
          checksPassed: true,
        }),
      ).toThrow(ValidationError);

      // 3. Simulated concurrent CAS conflict at repository layer (two writers seeing stale ASSIGNED status)
      const staleOrder = rt.handoffLedger.getWorkOrder(orderId);
      if (!staleOrder) throw new Error("Expected order");

      rt.handoffLedger.transitionWorkOrder({
        orderId,
        actorId: "antigravity-implementer",
        toStatus: "IN_PROGRESS",
        reason: "First writer won transition",
      });

      // Second concurrent writer attempting CAS transition from stale ASSIGNED status fails cleanly & rolls back!
      const transitionsBeforeConflict = rt.handoffRepository.listTransitions(orderId).length;
      expect(() =>
        rt.handoffRepository.updateWorkOrderWithTransition(
          { ...staleOrder, status: "CANCELLED", updatedAt: new Date().toISOString() },
          {
            transitionId: "tx-conflict-1",
            orderId,
            correlationId: staleOrder.correlationId,
            fromStatus: "ASSIGNED",
            toStatus: "CANCELLED",
            actorId: "antigravity-implementer",
            actorKind: "IMPLEMENTER_AGENT",
            reason: "Stale concurrent write",
            metadata: {},
            createdAt: new Date().toISOString(),
          },
          "ASSIGNED",
        ),
      ).toThrow(HandoffError);
      // Confirm atomic rollback: no orphan transition was inserted
      expect(rt.handoffRepository.listTransitions(orderId)).toHaveLength(transitionsBeforeConflict);

      // 4. Premature closure without approved verdict fails
      const receipt = rt.handoffLedger.recordRunReceipt({
        orderId,
        actorId: "antigravity-implementer",
        resultsSummary: "All checks green",
        checksPassed: true,
        submitForReview: true,
      });

      expect(() =>
        rt.handoffLedger.closeWorkOrder({
          orderId,
          actorId: "antigravity-implementer",
          closureSummary: "Premature close without review",
        }),
      ).toThrow(HandoffError);

      // 5. Independent review APPROVED succeeds, duplicate identical ReviewVerdict is rejected
      rt.handoffLedger.recordReviewVerdict({
        orderId,
        receiptId: receipt.receiptId,
        reviewerId: "chatgpt-reviewer",
        outcome: "APPROVED",
        evaluatedCriteria: ["CAS protects concurrent transitions"],
        justification: "Verified independently",
      });

      expect(() =>
        rt.handoffLedger.recordReviewVerdict({
          orderId,
          receiptId: receipt.receiptId,
          reviewerId: "chatgpt-reviewer",
          outcome: "APPROVED",
          evaluatedCriteria: ["CAS protects concurrent transitions"],
          justification: "Duplicate retry submission",
        }),
      ).toThrow(HandoffError);

      // 6. Mid-transaction rollback verification (invalid CAS on verdict insert leaves zero orphan verdict)
      const verdictsBefore = rt.handoffRepository.listReviewVerdicts(orderId).length;
      expect(() =>
        rt.handoffRepository.createReviewVerdictWithOrderUpdate({
          verdict: {
            verdictId: "verd-orphan-test",
            orderId,
            receiptId: receipt.receiptId,
            correlationId: order.correlationId,
            reviewerId: "chatgpt-reviewer",
            reviewerKind: "REVIEWER_AGENT",
            outcome: "REJECTED",
            evaluatedCriteria: ["Test"],
            findings: [],
            risks: [],
            justification: "Should roll back",
            requiresReexecution: true,
            createdAt: new Date().toISOString(),
          },
          updatedOrder: { ...order, status: "CHANGES_REQUESTED", reviewCycleCount: 2 },
          transition: {
            transitionId: "tx-orphan-test",
            orderId,
            correlationId: order.correlationId,
            fromStatus: "IN_REVIEW",
            toStatus: "CHANGES_REQUESTED",
            actorId: "chatgpt-reviewer",
            actorKind: "REVIEWER_AGENT",
            reason: "Stale CAS",
            metadata: {},
            createdAt: new Date().toISOString(),
          },
          expectedFromStatus: "IN_REVIEW", // Current status is APPROVED -> CAS fails!
        }),
      ).toThrow(HandoffError);
      expect(rt.handoffRepository.listReviewVerdicts(orderId)).toHaveLength(verdictsBefore);

      // 7. Two closure attempts -> first closes cleanly, second is idempotent without duplicate transition
      const closed1 = rt.handoffLedger.closeWorkOrder({
        orderId,
        actorId: "antigravity-implementer",
        closureSummary: "First verified closure",
      });
      expect(closed1.status).toBe("CLOSED");
      const transitionsAfterClose1 = rt.handoffRepository.listTransitions(orderId).length;

      const closed2 = rt.handoffLedger.closeWorkOrder({
        orderId,
        actorId: "antigravity-implementer",
        closureSummary: "Second idempotent close call",
      });
      expect(closed2.status).toBe("CLOSED");
      expect(rt.handoffRepository.listTransitions(orderId)).toHaveLength(transitionsAfterClose1);
    } finally {
      rt.close();
    }

    // 8. Reopen database after restart and verify complete immutable state
    const rt2 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });
    try {
      const recovered = rt2.handoffLedger.getWorkOrderDetails(orderId);
      expect(recovered?.order.status).toBe("CLOSED");
      expect(recovered?.receipts).toHaveLength(1);
      expect(recovered?.verdicts).toHaveLength(1);
      expect(recovered?.transitions.length).toBeGreaterThanOrEqual(4);
    } finally {
      rt2.close();
    }
  });

  it("Frente E: blocks symlink traversal in file.list/file.search and option injection in git.diff", async () => {
    const ws = createTempDir("synapse-frentee-ws-");
    const outside = createTempDir("synapse-frentee-out-");
    fs.writeFileSync(path.join(ws, "legit.txt"), "hello synapse\n", "utf8");
    fs.writeFileSync(path.join(outside, "secret-outside.txt"), "OUTSIDE_DATA\n", "utf8");
    fs.symlinkSync(
      outside,
      path.join(ws, "linked-outside"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const server = rt.createMcpServer({ actorId: "antigravity-implementer" });

      // 1. file.list recursive skips planted symlink
      const listRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "synapse.file.list", arguments: { recursive: true } },
      });
      const listResult = listRes?.result as
        | { structuredContent?: { entries?: Array<{ path: string }> } }
        | undefined;
      const entries = listResult?.structuredContent?.entries ?? [];
      expect(entries.some((e) => e.path.includes("secret-outside"))).toBe(false);
      expect(entries.some((e) => e.path === "legit.txt")).toBe(true);

      // 2. file.search skips planted symlink
      const searchRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "synapse.file.search", arguments: { query: "OUTSIDE_DATA" } },
      });
      const searchResult = searchRes?.result as
        | { structuredContent?: { matches?: unknown[] } }
        | undefined;
      const matches = searchResult?.structuredContent?.matches ?? [];
      expect(matches).toHaveLength(0);

      // 3. git.diff rejects option-like targetPath starting with '-'
      const diffRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "synapse.git.diff", arguments: { targetPath: "--no-index" } },
      });
      expect(diffRes?.error?.code).toBe(-32602);
    } finally {
      rt.close();
    }
  });
});
