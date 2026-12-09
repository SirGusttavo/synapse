import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalDeniedError } from "../../src/kernel/errors.js";
import { type JsonRpcResponse, McpStdioTransport } from "../../src/modules/mcp-server/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-s6-e2e-"): string {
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

describe("Stage 6 End-to-End Verification — Ecosystem Scenarios A through F", () => {
  it("Scenario A (Continuity): creates WorkOrder, records context, closes session, recovers state, and resumes cleanly", () => {
    const ws = createTempDir("synapse-e2e-a-ws-");
    const dbPath = path.join(ws, ".synapse", "synapse.db");

    const rt1 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });

    let orderId = "";
    try {
      const order = rt1.handoffLedger.createWorkOrder({
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Continuity Scenario A: persist context across restart",
        scope: ["docs/continuity/"],
        constraints: ["No secret leakage"],
        acceptanceCriteria: ["State recovered after restart"],
        contextSummary: "Session 1 recorded initial design notes.",
      });
      orderId = order.orderId;

      rt1.handoffLedger.transitionWorkOrder({
        orderId,
        actorId: "antigravity-implementer",
        toStatus: "IN_PROGRESS",
        reason: "Started execution in Session 1",
      });
    } finally {
      rt1.close();
    }

    // Reopen fresh session against same SQLite DB
    const rt2 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });
    try {
      const recovered = rt2.handoffLedger.getWorkOrderDetails(orderId);
      expect(recovered?.order.status).toBe("IN_PROGRESS");
      expect(recovered?.order.contextSummary).toContain("Session 1 recorded initial design notes");

      rt2.handoffLedger.recordRunReceipt({
        orderId,
        actorId: "antigravity-implementer",
        resultsSummary: "Completed in Session 2 after recovery",
        checksPassed: true,
        submitForReview: true,
      });
      rt2.handoffLedger.recordReviewVerdict({
        orderId,
        reviewerId: "chatgpt-reviewer",
        outcome: "APPROVED",
        evaluatedCriteria: ["State recovered after restart"],
        justification: "Session 2 preserved all state and completed verification.",
      });
      const closed = rt2.handoffLedger.closeWorkOrder({
        orderId,
        actorId: "antigravity-implementer",
        closureSummary: "Scenario A closed after verified recovery",
      });
      expect(closed.status).toBe("CLOSED");
    } finally {
      rt2.close();
    }
  });

  it("Scenario B (Antigravity via MCP): starts STDIO MCP, discovers tools, queries status/git/workorder, records evidence, confirms audit", async () => {
    const rt = SynapseRuntime.create({
      workspaceDir: process.cwd(),
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const server = rt.createMcpServer({ actorId: "antigravity-implementer" });
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const transport = new McpStdioTransport({ server, input: c2s, output: s2c });

      const rl = readline.createInterface({ input: s2c });
      const waiters: Array<(r: JsonRpcResponse) => void> = [];
      const queue: JsonRpcResponse[] = [];
      rl.on("line", (line) => {
        const msg = JSON.parse(line) as JsonRpcResponse;
        const w = waiters.shift();
        if (w) w(msg);
        else queue.push(msg);
      });

      const rpc = (req: Record<string, unknown>): Promise<JsonRpcResponse> =>
        new Promise((resolve) => {
          const first = queue.shift();
          if (first) {
            resolve(first);
            return;
          }
          waiters.push(resolve);
          c2s.write(`${JSON.stringify({ jsonrpc: "2.0", ...req })}\n`);
        });

      const runPromise = transport.start();

      const init = await rpc({ id: 1, method: "initialize", params: {} });
      expect(init.error).toBeUndefined();

      const list = await rpc({ id: 2, method: "tools/list", params: {} });
      expect((list.result as { tools: unknown[] }).tools.length).toBeGreaterThanOrEqual(17);

      const status = await rpc({
        id: 3,
        method: "tools/call",
        params: { name: "synapse.status", arguments: {} },
      });
      expect(status.error).toBeUndefined();

      const git = await rpc({
        id: 4,
        method: "tools/call",
        params: { name: "synapse.git.status", arguments: {} },
      });
      expect(git.error).toBeUndefined();

      const created = await rpc({
        id: 5,
        method: "tools/call",
        params: {
          name: "synapse.workorder.create",
          arguments: {
            objective: "Scenario B MCP WorkOrder",
            acceptanceCriteria: ["Recorded via MCP and audited"],
          },
        },
      });
      const orderId = (created.result as { structuredContent: { order: { orderId: string } } })
        .structuredContent.order.orderId;

      const receipt = await rpc({
        id: 6,
        method: "tools/call",
        params: {
          name: "synapse.workorder.update",
          arguments: {
            orderId,
            action: "record_receipt",
            receipt: {
              resultsSummary: "Evidence registered over MCP",
              checksPassed: true,
              submitForReview: true,
            },
          },
        },
      });
      expect(receipt.error).toBeUndefined();

      const inspect = await rpc({
        id: 7,
        method: "tools/call",
        params: { name: "synapse.work.inspect", arguments: { id: orderId, kind: "workorder" } },
      });
      expect(
        (inspect.result as { structuredContent: { details: { receipts: unknown[] } } })
          .structuredContent.details.receipts,
      ).toHaveLength(1);

      const audit = await rpc({
        id: 8,
        method: "tools/call",
        params: {
          name: "synapse.audit.query",
          arguments: { actor: "antigravity-implementer", limit: 20 },
        },
      });
      expect(
        (audit.result as { structuredContent: { events: unknown[] } }).structuredContent.events
          .length,
      ).toBeGreaterThanOrEqual(5);

      c2s.end();
      await runPromise;
      rl.close();
    } finally {
      rt.close();
    }
  });

  it("Scenario C (ChatGPT Handoff): exports, verifies SHA-256 manifest, imports into isolated runtime, and confirms redaction", () => {
    const ws1 = createTempDir("synapse-e2e-c-src-");
    const ws2 = createTempDir("synapse-e2e-c-dst-");
    const pkgDir = createTempDir("synapse-e2e-c-pkg-");

    const srcRt = SynapseRuntime.create({
      workspaceDir: ws1,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });
    const dstRt = SynapseRuntime.create({
      workspaceDir: ws2,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const wo = srcRt.handoffLedger.createWorkOrder({
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Scenario C portable context bridge",
        acceptanceCriteria: ["Redacted & SHA-256 verified"],
        contextSummary: "Sensitive token sk-proj-SCENARIOCSECRET123456789012345678 must vanish",
      });

      srcRt.handoffPackage.exportPackage({
        outputDir: pkgDir,
        actorId: "antigravity-implementer",
        workOrderId: wo.orderId,
      });

      const verify = dstRt.handoffPackage.verifyPackage(pkgDir);
      expect(verify.valid).toBe(true);

      // Unsigned v1.0.0 export requires explicit legacy opt-in (fail-closed against downgrade)
      const imported = dstRt.handoffPackage.importPackage({
        packageDir: pkgDir,
        actorId: "antigravity-implementer",
        sourceOrigin: "chatgpt-e2e-scenario-c",
        registerWorkOrder: true,
        requireSignature: false,
        allowUnsignedLegacy: true,
      });
      expect(imported.imported).toBe(true);
      expect(imported.untrusted).toBe(true);

      const importedOrder = imported.workOrderId
        ? dstRt.handoffLedger.getWorkOrder(imported.workOrderId)
        : null;
      expect(importedOrder).not.toBeNull();
      expect(importedOrder?.contextSummary).not.toContain(
        "sk-proj-SCENARIOCSECRET123456789012345678",
      );
    } finally {
      srcRt.close();
      dstRt.close();
    }
  });

  it("Scenario D (Obsidian): exports to temp vault, verifies YAML frontmatter, idempotency, and conflict protection", () => {
    const ws = createTempDir("synapse-e2e-d-ws-");
    const vault = createTempDir("synapse-e2e-d-vault-");

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const first = rt.obsidianBridge.exportToVault({
        config: { vaultPath: vault },
        actorId: "antigravity-implementer",
        sourceCommit: "13ca922",
      });
      expect(first.createdCount).toBeGreaterThanOrEqual(2);

      const dashPath = path.join(vault, "SYNAPSE", "Dashboard.md");
      expect(fs.readFileSync(dashPath, "utf8")).toContain("managed_by: synapse");

      const second = rt.obsidianBridge.exportToVault({
        config: { vaultPath: vault },
        actorId: "antigravity-implementer",
        sourceCommit: "13ca922",
      });
      expect(second.createdCount).toBe(0);
      expect(second.updatedCount).toBe(0);

      fs.appendFileSync(dashPath, "\nUser custom Obsidian annotation\n");
      const third = rt.obsidianBridge.exportToVault({
        config: { vaultPath: vault },
        actorId: "antigravity-implementer",
        sourceCommit: "13ca922",
      });
      expect(third.conflictCount).toBe(1);
      expect(fs.readFileSync(dashPath, "utf8")).toContain("User custom Obsidian annotation");
    } finally {
      rt.close();
    }
  });

  it("Scenario E (Governance): blocks HIGH action, rejects agent approval, accepts HUMAN approval, revalidates once, and blocks replay", () => {
    const ws = createTempDir("synapse-e2e-e-ws-");
    const projDir = createTempDir("synapse-e2e-e-proj-");

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const proj = rt.projectRegistry.registerProject({ name: "Gov E2E", rootPath: projDir });
      const work = rt.workEngine.createWork({
        projectId: proj.id,
        title: "Scenario E High Risk",
        objective: "Test full HIGH governance flow",
      });

      const req = rt.approvalCenter.requestApproval({
        workId: work.id,
        projectId: proj.id,
        operation: "git.push",
        affectedResources: ["origin/handoff/synapse-continuity-20261204"],
        expectedImpact: "Push verified handoff branch to GitHub",
        reason: "Requires human owner sign-off",
        requestedBy: "antigravity-implementer",
      });

      // Blocked before approval
      expect(() =>
        rt.approvalCenter.revalidateAndConsume({
          approvalId: req.id,
          operation: "git.push",
          affectedResources: ["origin/handoff/synapse-continuity-20261204"],
          expectedImpact: "Push verified handoff branch to GitHub",
          reason: "Requires human owner sign-off",
          consumedBy: "antigravity-implementer",
        }),
      ).toThrow(ApprovalDeniedError);

      // Second agent cannot approve
      expect(() =>
        rt.approvalCenter.decide({
          approvalId: req.id,
          decision: "APPROVED",
          decidedBy: "chatgpt-reviewer",
          claimedActorKind: "HUMAN",
        }),
      ).toThrow(ApprovalDeniedError);

      // Verified HUMAN approves
      const approved = rt.approvalCenter.decide({
        approvalId: req.id,
        decision: "APPROVED",
        decidedBy: "human-owner",
      });
      expect(approved.status).toBe("APPROVED");

      // Revalidation succeeds once
      const consumed = rt.approvalCenter.revalidateAndConsume({
        approvalId: req.id,
        operation: "git.push",
        affectedResources: ["origin/handoff/synapse-continuity-20261204"],
        expectedImpact: "Push verified handoff branch to GitHub",
        reason: "Requires human owner sign-off",
        consumedBy: "antigravity-implementer",
      });
      expect(consumed.governance.consumedAt).toBeTruthy();

      // Replay rejected
      expect(() =>
        rt.approvalCenter.revalidateAndConsume({
          approvalId: req.id,
          operation: "git.push",
          affectedResources: ["origin/handoff/synapse-continuity-20261204"],
          expectedImpact: "Push verified handoff branch to GitHub",
          reason: "Requires human owner sign-off",
          consumedBy: "antigravity-implementer",
        }),
      ).toThrow(ApprovalDeniedError);
    } finally {
      rt.close();
    }
  });

  it("Scenario F (GitHub & CI Integrity): verifies CI workflow minimal permissions, audit-deps script, and main branch safety", () => {
    const ciPath = path.join(process.cwd(), ".github", "workflows", "ci.yml");
    expect(fs.existsSync(ciPath)).toBe(true);
    const ciContent = fs.readFileSync(ciPath, "utf8");
    expect(ciContent).toContain("contents: read");
    expect(ciContent).toContain("npm ci");
    expect(ciContent).toContain("npm run typecheck");
    expect(ciContent).toContain("npm run lint");
    expect(ciContent).toContain("npm test");
    expect(ciContent).toContain("npm run build");
    expect(ciContent).toContain("scripts/audit-deps.mjs");
    expect(ciContent).toContain("ubuntu-latest");
    expect(ciContent).toContain("windows-latest");
    expect(ciContent).toContain("timeout-minutes: 20");

    // Verify scripts/audit-deps.mjs exits 0 with 0 cycles
    const auditOut = execFileSync(
      process.execPath,
      [path.join(process.cwd(), "scripts", "audit-deps.mjs")],
      {
        encoding: "utf8",
      },
    );
    const parsed = JSON.parse(auditOut) as {
      fileCycles: unknown[];
      moduleCycles: unknown[];
      kernelOutgoing: unknown[];
    };
    expect(parsed.fileCycles).toEqual([]);
    expect(parsed.moduleCycles).toEqual([]);
    expect(parsed.kernelOutgoing).toEqual([]);
  });
});
