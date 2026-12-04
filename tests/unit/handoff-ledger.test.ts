import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HandoffError, PolicyDeniedError } from "../../src/kernel/errors.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-ledger-test-"): string {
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

describe("Multi-Agent Handoff Ledger — Persistence, Circuit Breaker & Verifiable Closure", () => {
  it("persists full WorkOrder -> RunReceipt -> ReviewVerdict -> Closure cycle across database restarts and redacts secrets", () => {
    const ws = createTempDir("synapse-ledger-ws-");
    const dbPath = path.join(ws, ".synapse", "synapse.db");

    const rt1 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });

    let orderId = "";
    try {
      const order = rt1.handoffLedger.createWorkOrder({
        idempotencyKey: "wo-idem-001",
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Implement MCP server with key sk-proj-SECRET12345678901234567890 redacted",
        scope: ["src/modules/mcp-server/"],
        constraints: ["No arbitrary shell exposure"],
        acceptanceCriteria: ["STDIO handshake passes", "Audit logged"],
        contextSummary: "Stage 6 Phase 4",
        riskLevel: "MEDIUM",
      });
      orderId = order.orderId;

      // Secret redaction check
      expect(order.objective).not.toContain("sk-proj-SECRET12345678901234567890");
      expect(order.status).toBe("ASSIGNED");

      // Idempotency check returns exact same order
      const duplicate = rt1.handoffLedger.createWorkOrder({
        idempotencyKey: "wo-idem-001",
        createdBy: "chatgpt-reviewer",
        objective: "Duplicate call",
        acceptanceCriteria: ["Duplicate"],
      });
      expect(duplicate.orderId).toBe(order.orderId);

      // Child WorkOrder linked to parent
      const child = rt1.handoffLedger.createWorkOrder({
        parentOrderId: order.orderId,
        correlationId: order.correlationId,
        createdBy: "chatgpt-reviewer",
        objective: "Sub-task: write STDIO integration tests",
        acceptanceCriteria: ["Tests pass"],
      });
      expect(child.parentOrderId).toBe(order.orderId);

      // Cannot close purely via message without receipt & review verdict
      expect(() =>
        rt1.handoffLedger.closeWorkOrder({
          orderId: order.orderId,
          actorId: "antigravity-implementer",
          closureSummary: "Trust me, it's done",
        }),
      ).toThrow(HandoffError);

      // Antigravity executes and records RunReceipt
      const receipt = rt1.handoffLedger.recordRunReceipt({
        orderId: order.orderId,
        actorId: "antigravity-implementer",
        branch: "handoff/synapse-continuity-20261204",
        startCommit: "13ca922",
        endCommit: "abc1234",
        changedFiles: ["src/modules/mcp-server/server.ts"],
        commandsExecuted: ["npm test"],
        testsExecuted: ["tests/integration/mcp-stdio.test.ts"],
        resultsSummary: "All checks passed cleanly",
        durationMs: 1200,
        checksPassed: true,
        submitForReview: true,
      });
      expect(receipt.checksPassed).toBe(true);
      expect(rt1.handoffLedger.getWorkOrder(order.orderId)?.status).toBe("IN_REVIEW");

      // Implementer cannot review their own receipt (self-review denied)
      expect(() =>
        rt1.handoffLedger.recordReviewVerdict({
          orderId: order.orderId,
          receiptId: receipt.receiptId,
          reviewerId: "antigravity-implementer",
          outcome: "APPROVED",
          evaluatedCriteria: ["STDIO handshake passes"],
          justification: "Self approval attempt",
        }),
      ).toThrow(PolicyDeniedError);
    } finally {
      rt1.close();
    }

    // Reopen fresh runtime from same SQLite DB (simulates session restart / crash recovery)
    const rt2 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });

    try {
      const details = rt2.handoffLedger.getWorkOrderDetails(orderId);
      expect(details).not.toBeNull();
      expect(details?.order.status).toBe("IN_REVIEW");
      expect(details?.receipts).toHaveLength(1);
      expect(details?.childOrders).toHaveLength(1);

      // Independent reviewer (ChatGPT) approves
      const reviewRes = rt2.handoffLedger.recordReviewVerdict({
        orderId,
        reviewerId: "chatgpt-reviewer",
        outcome: "APPROVED",
        evaluatedCriteria: ["STDIO handshake passes", "Audit logged"],
        justification: "Verified receipt and test evidence.",
      });
      expect(reviewRes.order.status).toBe("APPROVED");
      expect(reviewRes.circuitBreakerTripped).toBe(false);

      // Now verifiable closure gate succeeds
      const closed = rt2.handoffLedger.closeWorkOrder({
        orderId,
        actorId: "antigravity-implementer",
        closureSummary: "Verified receipt + independent approval recorded.",
      });
      expect(closed.status).toBe("CLOSED");
      expect(closed.closedAt).toBeTruthy();

      const finalDetails = rt2.handoffLedger.getWorkOrderDetails(orderId);
      expect(finalDetails?.transitions.length).toBeGreaterThanOrEqual(5);
    } finally {
      rt2.close();
    }
  });

  it("trips circuit breaker after 3 failed review cycles and requires HUMAN to resolve escalation", () => {
    const ws = createTempDir("synapse-ledger-cb-");
    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const order = runtime.handoffLedger.createWorkOrder({
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Fix flaky edge case",
        acceptanceCriteria: ["Edge case passes"],
        maxReviewCycles: 3,
      });

      for (let cycle = 1; cycle <= 3; cycle++) {
        runtime.handoffLedger.recordRunReceipt({
          orderId: order.orderId,
          actorId: "antigravity-implementer",
          resultsSummary: `Attempt ${cycle}`,
          checksPassed: false,
          submitForReview: true,
        });
        const res = runtime.handoffLedger.recordReviewVerdict({
          orderId: order.orderId,
          reviewerId: "chatgpt-reviewer",
          outcome: "CHANGES_REQUESTED",
          evaluatedCriteria: ["Edge case passes"],
          findings: [`Issue persisted on cycle ${cycle}`],
          justification: `Needs rework (cycle ${cycle})`,
        });

        if (cycle < 3) {
          expect(res.circuitBreakerTripped).toBe(false);
          expect(res.order.status).toBe("CHANGES_REQUESTED");
        } else {
          expect(res.circuitBreakerTripped).toBe(true);
          expect(res.order.status).toBe("ESCALATED_TO_HUMAN");
        }
      }

      // Non-HUMAN cannot resume an ESCALATED_TO_HUMAN order
      expect(() =>
        runtime.handoffLedger.transitionWorkOrder({
          orderId: order.orderId,
          actorId: "antigravity-implementer",
          toStatus: "IN_PROGRESS",
          reason: "Agent trying to bypass escalation",
        }),
      ).toThrow(PolicyDeniedError);

      // HUMAN owner can resolve/resume escalation
      const resumed = runtime.handoffLedger.transitionWorkOrder({
        orderId: order.orderId,
        actorId: "human-owner",
        toStatus: "IN_PROGRESS",
        reason: "Human owner provided architecture guidance",
      });
      expect(resumed.status).toBe("IN_PROGRESS");
    } finally {
      runtime.close();
    }
  });
});
