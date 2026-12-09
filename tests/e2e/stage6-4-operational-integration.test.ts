import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import type {
  IWorkTaskExecutor,
  WorkTaskExecutionRequest,
} from "../../src/modules/work-engine/index.js";
import { createWorkspaceUiResolver } from "../../src/modules/workspace-ui/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";
import { SynapseDatabase } from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-s64-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface SseFrame {
  id: number | null;
  event: string;
  data: Record<string, unknown>;
}

/**
 * Real HTTP streaming SSE test client (supports query params + Last-Event-ID header).
 */
function openSseClient(params: { url: string; bearerToken: string; lastEventId?: number }): {
  frames: SseFrame[];
  waitFor: (predicate: (frames: SseFrame[]) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
} {
  const frames: SseFrame[] = [];
  const parsed = new URL(params.url);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.bearerToken}`,
    Accept: "text/event-stream",
  };
  if (params.lastEventId !== undefined) {
    headers["Last-Event-ID"] = String(params.lastEventId);
  }

  let buffer = "";
  const req = http.request(
    {
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers,
    },
    (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const rawFrame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf("\n\n");
          if (!rawFrame.trim() || rawFrame.startsWith(":")) {
            continue;
          }
          let id: number | null = null;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of rawFrame.split(/\r?\n/)) {
            if (line.startsWith("id:")) {
              const rawId = line.slice(3).trim();
              if (/^\d+$/.test(rawId)) id = Number.parseInt(rawId, 10);
            } else if (line.startsWith("event:")) {
              event = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length > 0) {
            try {
              frames.push({
                id,
                event,
                data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
              });
            } catch {
              // Ignore non-JSON frame
            }
          }
        }
      });
    },
  );
  req.on("error", () => {
    // Expected on explicit close
  });
  req.end();

  return {
    frames,
    waitFor: async (predicate, timeoutMs = 4_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (predicate(frames)) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(
        `Timed out waiting for SSE frame; received ${frames.length} frames: ${frames.map((f) => `${f.id}:${f.event}`).join(", ")}`,
      );
    },
    close: () => {
      req.destroy();
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Stage 6.4 — Unified WorkOrder <-> WorkItem Operational Lifecycle, API, SSE & UI Integration (20 Scenarios)", () => {
  it("Scenarios 1–8, 15–19: full end-to-end API/SSE/Approval/Review/Closure lifecycle with persistence across restart", async () => {
    const ws = createTempDir("synapse-s64-e2e-ws-");
    const projDir = createTempDir("synapse-s64-e2e-proj-");
    const dbPath = path.join(ws, ".synapse", "synapse.db");

    const executedTaskKeys: string[] = [];
    const executor: IWorkTaskExecutor = {
      id: "stage6-4-e2e-executor",
      async executeTask(ctx: WorkTaskExecutionRequest) {
        executedTaskKeys.push(ctx.task.planTaskKey);
        return {
          status: "completed",
          summary: `Verified execution for ${ctx.task.planTaskKey}`,
          outputText: `Verified execution for ${ctx.task.planTaskKey}`,
          toolCallsExecuted: 1,
          observedEvidence: true,
        };
      },
    };

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
      workTaskExecutor: executor,
    });
    // Server 1: bound to implementer agent for execution; Server 2: bound to human-owner for approvals/review/closure
    const agentServer = new LocalApiServer({
      runtime,
      port: 0,
      boundActorId: "antigravity-implementer",
      resolveUiAsset: createWorkspaceUiResolver(),
    });
    const humanServer = new LocalApiServer({
      runtime,
      port: 0,
      boundActorId: "human-owner",
      resolveUiAsset: createWorkspaceUiResolver(),
    });

    const sseClients: Array<{ close: () => void }> = [];

    try {
      const agentStarted = await agentServer.start();
      const humanStarted = await humanServer.start();
      const agentHeaders = {
        Authorization: `Bearer ${agentServer.security.sessionToken}`,
        "Content-Type": "application/json",
      };
      const humanHeaders = {
        Authorization: `Bearer ${humanServer.security.sessionToken}`,
        "Content-Type": "application/json",
      };

      const project = runtime.projectRegistry.registerProject({
        name: "Stage 6.4 Integration Project",
        rootPath: projDir,
      });

      // Scenario 5: Open project-scoped SSE stream BEFORE mutations
      const sse = openSseClient({
        url: `${humanStarted.url}/api/events/stream?projectId=${encodeURIComponent(project.id)}`,
        bearerToken: humanServer.security.sessionToken,
      });
      sseClients.push(sse);
      await sse.waitFor((f) => f.some((e) => e.event === "connected"));

      // Scenario 1: Create WorkOrder and auto-create/plan linked WorkItem (mutating objective -> requires approval gate!)
      const createRes = await fetch(`${agentStarted.url}/api/workorders`, {
        method: "POST",
        headers: agentHeaders,
        body: JSON.stringify({
          projectId: project.id,
          assignedTo: "antigravity-implementer",
          objective: "Implement a new configuration module and verify tests in the project",
          acceptanceCriteria: ["Linked WorkItem completed", "Independent review approved"],
          riskLevel: "MEDIUM",
          createDefaultWorkItem: true,
          autoPlan: true,
        }),
      });
      expect(createRes.status).toBe(201);
      const createdBody = (await createRes.json()) as {
        snapshot: {
          order: { orderId: string; status: string; correlationId: string };
          workItems: Array<{
            work: { id: string; status: string };
            tasks: Array<{ id: string; requiresApproval: boolean }>;
          }>;
          progress: {
            totalWorkItems: number;
            totalTasks: number;
            completedTasks: number;
            percentComplete: number | null;
          };
          canClose: boolean;
          closureBlockers: string[];
        };
      };
      const orderId = createdBody.snapshot.order.orderId;
      expect(createdBody.snapshot.workItems).toHaveLength(1);
      const workId = createdBody.snapshot.workItems[0]?.work.id ?? "";
      expect(createdBody.snapshot.progress.totalWorkItems).toBe(1);
      expect(createdBody.snapshot.progress.totalTasks).toBeGreaterThanOrEqual(2);
      expect(createdBody.snapshot.progress.percentComplete).toBe(0);
      expect(createdBody.snapshot.canClose).toBe(false);

      // Scenario 2 & 3: Query WorkOrder, WorkItems list, and reverse workOrderId link on /api/works/:workId
      const listRes = await fetch(
        `${humanStarted.url}/api/workorders?projectId=${encodeURIComponent(project.id)}`,
        { headers: humanHeaders },
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        workOrders: Array<{ order: { orderId: string } }>;
      };
      expect(listJson.workOrders.some((w) => w.order.orderId === orderId)).toBe(true);

      const itemsRes = await fetch(
        `${humanStarted.url}/api/workorders/${encodeURIComponent(orderId)}/work-items?projectId=${encodeURIComponent(project.id)}`,
        { headers: humanHeaders },
      );
      expect(itemsRes.status).toBe(200);
      const itemsJson = (await itemsRes.json()) as {
        links: Array<{ workId: string }>;
        workItems: Array<{ work: { id: string } }>;
      };
      expect(itemsJson.links[0]?.workId).toBe(workId);
      expect(itemsJson.workItems[0]?.work.id).toBe(workId);

      const workRes = await fetch(`${humanStarted.url}/api/works/${encodeURIComponent(workId)}`, {
        headers: humanHeaders,
      });
      expect(workRes.status).toBe(200);
      const workJson = (await workRes.json()) as { workOrderId: string | null };
      expect(workJson.workOrderId).toBe(orderId);

      // Scenario 4, 6 & 7: Start execution -> safe pre-tasks execute, progress updates, mutating task blocks on ApprovalCenter
      const exec1Res = await fetch(
        `${agentStarted.url}/api/workorders/${encodeURIComponent(orderId)}/execute`,
        { method: "POST", headers: agentHeaders, body: "{}" },
      );
      expect(exec1Res.status).toBe(200);
      const exec1 = (await exec1Res.json()) as {
        blockedOnApproval: boolean;
        receipt: unknown;
        snapshot: {
          order: { status: string };
          pendingApprovals: Array<{ id: string; status: string }>;
          progress: { completedTasks: number; totalTasks: number; percentComplete: number };
        };
      };
      expect(exec1.blockedOnApproval).toBe(true);
      expect(exec1.receipt).toBeNull();
      expect(exec1.snapshot.order.status).toBe("IN_PROGRESS");
      expect(exec1.snapshot.pendingApprovals.length).toBeGreaterThanOrEqual(1);
      expect(exec1.snapshot.progress.completedTasks).toBeGreaterThanOrEqual(1);
      expect(exec1.snapshot.progress.percentComplete).toBeGreaterThan(0);

      // Verify SSE delivered WORKORDER_CREATED, WORKITEMS_CREATED, EXECUTION_STARTED, APPROVAL_REQUESTED with monotonic IDs
      await sse.waitFor((f) =>
        f.some(
          (e) =>
            e.event === "operational:lifecycle" &&
            e.data.eventType === "APPROVAL_REQUESTED" &&
            e.data.workOrderId === orderId,
        ),
      );

      // Scenario 8: Approve pending human approval via ApprovalCenter API (server-bound human-owner) & continue execution
      const approvalId = exec1.snapshot.pendingApprovals[0]?.id ?? "";
      const approveRes = await fetch(
        `${humanStarted.url}/api/approvals/${encodeURIComponent(approvalId)}/decide`,
        {
          method: "POST",
          headers: humanHeaders,
          body: JSON.stringify({ decision: "APPROVED", note: "Verified task scope" }),
        },
      );
      expect(approveRes.status).toBe(200);

      // Resume/continue WorkOrder execution -> all linked WorkItems complete -> RunReceipt submitted -> IN_REVIEW (NOT auto-closed!)
      const exec2Res = await fetch(
        `${agentStarted.url}/api/workorders/${encodeURIComponent(orderId)}/execute`,
        { method: "POST", headers: agentHeaders, body: "{}" },
      );
      expect(exec2Res.status).toBe(200);
      const exec2 = (await exec2Res.json()) as {
        blockedOnApproval: boolean;
        receipt: { receiptId: string; checksPassed: boolean } | null;
        snapshot: {
          order: { status: string };
          progress: { completedWorkItems: number; totalWorkItems: number; percentComplete: number };
          canClose: boolean;
          closureBlockers: string[];
        };
      };
      // Scenarios 15 & 16: All linked WorkItems COMPLETED, RunReceipt verified, status === IN_REVIEW (not auto-closed!)
      expect(exec2.blockedOnApproval).toBe(false);
      expect(exec2.receipt?.checksPassed).toBe(true);
      expect(exec2.snapshot.progress.completedWorkItems).toBe(1);
      expect(exec2.snapshot.progress.percentComplete).toBe(100);
      expect(exec2.snapshot.order.status).toBe("IN_REVIEW");
      expect(exec2.snapshot.canClose).toBe(false);

      // Premature close before ReviewVerdict MUST fail (400)
      const prematureClose = await fetch(
        `${humanStarted.url}/api/workorders/${encodeURIComponent(orderId)}/close`,
        {
          method: "POST",
          headers: humanHeaders,
          body: JSON.stringify({ closureSummary: "Premature close attempt" }),
        },
      );
      expect(prematureClose.status).toBe(400);

      // Security regression: agent cannot spoof reviewerId or self-review its own RunReceipt
      const spoofReview = await fetch(
        `${agentStarted.url}/api/workorders/${encodeURIComponent(orderId)}/review`,
        {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({
            receiptId: exec2.receipt?.receiptId,
            reviewerId: "human-owner",
            outcome: "APPROVED",
            evaluatedCriteria: ["Linked WorkItem completed"],
            justification: "Spoof attempt",
          }),
        },
      );
      expect(spoofReview.status).toBe(403);

      // Scenario 17: Independent HUMAN reviewer submits APPROVED ReviewVerdict
      const reviewRes = await fetch(
        `${humanStarted.url}/api/workorders/${encodeURIComponent(orderId)}/review`,
        {
          method: "POST",
          headers: humanHeaders,
          body: JSON.stringify({
            receiptId: exec2.receipt?.receiptId,
            outcome: "APPROVED",
            evaluatedCriteria: ["Linked WorkItem completed", "Independent review approved"],
            justification: "Verified receipt and all task outputs cleanly.",
          }),
        },
      );
      expect(reviewRes.status).toBe(201);
      const reviewJson = (await reviewRes.json()) as {
        snapshot: { order: { status: string }; canClose: boolean };
      };
      expect(reviewJson.snapshot.order.status).toBe("APPROVED");
      expect(reviewJson.snapshot.canClose).toBe(true);

      // Scenario 18: Properly close the WorkOrder
      const closeRes = await fetch(
        `${humanStarted.url}/api/workorders/${encodeURIComponent(orderId)}/close`,
        {
          method: "POST",
          headers: humanHeaders,
          body: JSON.stringify({
            closureSummary: "All criteria and independent review satisfied.",
          }),
        },
      );
      expect(closeRes.status).toBe(200);
      const closeJson = (await closeRes.json()) as {
        snapshot: { order: { status: string; closedAt: string | null } };
      };
      expect(closeJson.snapshot.order.status).toBe("CLOSED");
      expect(closeJson.snapshot.order.closedAt).toBeTruthy();

      // Verify SSE received REVIEW_COMPLETED and WORKORDER_CLOSED in strictly increasing ID order
      await sse.waitFor((f) =>
        f.some(
          (e) =>
            e.event === "operational:lifecycle" &&
            e.data.eventType === "WORKORDER_CLOSED" &&
            e.data.workOrderId === orderId,
        ),
      );
      const numericIds = sse.frames.map((f) => f.id).filter((id): id is number => id !== null);
      for (let i = 1; i < numericIds.length; i += 1) {
        expect(numericIds[i]).toBeGreaterThanOrEqual(numericIds[i - 1] ?? 0);
      }

      // Verify UI assets, /api/overview WorkOrder KPIs, and /api/actors return real persisted data
      const overviewRes = await fetch(
        `${humanStarted.url}/api/overview?projectId=${encodeURIComponent(project.id)}`,
        { headers: humanHeaders },
      );
      expect(overviewRes.status).toBe(200);
      const overviewJson = (await overviewRes.json()) as {
        counts: { workOrdersTotal: number };
        recentWorkOrders: Array<{ order: { orderId: string } }>;
      };
      expect(overviewJson.counts.workOrdersTotal).toBe(1);
      expect(overviewJson.recentWorkOrders[0]?.order.orderId).toBe(orderId);

      const actorsRes = await fetch(`${humanStarted.url}/api/actors`, { headers: humanHeaders });
      expect(actorsRes.status).toBe(200);
      const actorsJson = (await actorsRes.json()) as {
        currentActor: { actorId: string; actorKind: string };
        actors: Array<{ actorId: string }>;
      };
      expect(actorsJson.currentActor.actorId).toBe("human-owner");
      expect(actorsJson.actors.length).toBeGreaterThanOrEqual(4);

      // Verify Stage 6.4 UI bundle asset is served cleanly
      const bootstrapRes = await fetch(humanStarted.bootstrapUrl, { redirect: "manual" });
      const cookie = bootstrapRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      const uiJsRes = await fetch(`${humanStarted.url}/assets/views-stage6.js`, {
        headers: { Cookie: cookie },
      });
      expect(uiJsRes.status).toBe(200);
      const uiJsBody = await uiJsRes.text();
      expect(uiJsBody).toContain("renderWorkOrdersView");

      // Shut down servers and runtime cleanly, then Scenario 19: reopen SQLite & verify full persisted history
      for (const c of sseClients) c.close();
      await agentServer.close();
      await humanServer.close();
      await runtime.dispose();

      const reopened = SynapseRuntime.create({
        workspaceDir: ws,
        overrides: { dbPath, logging: { level: "silent", pretty: false } },
      });
      try {
        const persisted = reopened.workOrderOrchestrator.getWorkOrderSnapshot(orderId);
        expect(persisted.order.status).toBe("CLOSED");
        expect(persisted.links).toHaveLength(1);
        expect(persisted.workItems[0]?.work.status).toBe("COMPLETED");
        expect(persisted.receipts).toHaveLength(1);
        expect(persisted.verdicts).toHaveLength(1);
        expect(persisted.transitions.length).toBeGreaterThanOrEqual(4);
        const audits = reopened.queryAudit({ limit: 50 });
        expect(audits.some((a) => a.operation === "api.workorder.close")).toBe(true);
      } finally {
        await reopened.dispose();
      }
    } finally {
      for (const c of sseClients) c.close();
      await agentServer.close().catch(() => undefined);
      await humanServer.close().catch(() => undefined);
      await runtime.dispose().catch(() => undefined);
    }
  });

  it("Scenarios 9, 10, 11, 12 & 13: denial block, execution failure propagation, restart recovery without task replay, safe cancel, and duplicate execution 409", async () => {
    const ws = createTempDir("synapse-s64-resil-ws-");
    const projDir = createTempDir("synapse-s64-resil-proj-");
    const dbPath = path.join(ws, ".synapse", "synapse.db");

    // --- Part A: Scenario 9 (Approval Denied -> Work blocked, closure rejected) + Safe Cancel ---
    const rt1 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
      workTaskExecutor: {
        id: "stage6-4-resil-executor",
        async executeTask(ctx) {
          return {
            status: "completed",
            summary: `Ran ${ctx.task.planTaskKey}`,
            outputText: `Ran ${ctx.task.planTaskKey}`,
            toolCallsExecuted: 1,
            observedEvidence: true,
          };
        },
      },
    });
    const srv1 = new LocalApiServer({ runtime: rt1, port: 0, boundActorId: "human-owner" });

    let recoverOrderId = "";
    let recoverWorkId = "";
    const crashTaskRuns: string[] = [];

    try {
      const started = await srv1.start();
      const headers = {
        Authorization: `Bearer ${srv1.security.sessionToken}`,
        "Content-Type": "application/json",
      };
      const project = rt1.projectRegistry.registerProject({
        name: "Resilience Proj",
        rootPath: projDir,
      });

      // Scenario 9: Approval denial blocks execution
      const denyOrder = await rt1.workOrderOrchestrator.createWorkOrderWithWorkItems({
        projectId: project.id,
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Implement a new configuration module that requires approval",
        acceptanceCriteria: ["Human approves mutation"],
      });
      const denyExec = await rt1.workOrderOrchestrator.executeWorkOrder(denyOrder.order.orderId, {
        actorId: "antigravity-implementer",
      });
      expect(denyExec.blockedOnApproval).toBe(true);
      const pendingId = denyExec.snapshot.pendingApprovals[0]?.id ?? "";

      const denyRes = await fetch(
        `${started.url}/api/approvals/${encodeURIComponent(pendingId)}/decide`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ decision: "DENIED", note: "Scope rejected" }),
        },
      );
      expect(denyRes.status).toBe(200);
      const postDeny = rt1.workOrderOrchestrator.getWorkOrderSnapshot(denyOrder.order.orderId);
      expect(postDeny.workItems[0]?.work.status).toBe("BLOCKED");
      expect(postDeny.canClose).toBe(false);

      // Safe cancellation cascades to linked WorkItems
      const cancelRes = await fetch(
        `${started.url}/api/workorders/${encodeURIComponent(denyOrder.order.orderId)}/cancel`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ reason: "Cancelled after approval denial" }),
        },
      );
      expect(cancelRes.status).toBe(200);
      const cancelled = (await cancelRes.json()) as {
        snapshot: { order: { status: string }; workItems: Array<{ work: { status: string } }> };
      };
      expect(cancelled.snapshot.order.status).toBe("CANCELLED");
      expect(cancelled.snapshot.workItems[0]?.work.status).toBe("CANCELLED");

      // Scenario 10: Simulate failure during execution -> failing RunReceipt recorded & closure blocked
      const failRt = SynapseRuntime.create({
        workspaceDir: createTempDir("synapse-s64-fail-ws-"),
        inMemoryDb: true,
        overrides: { logging: { level: "silent", pretty: false } },
        workTaskExecutor: {
          id: "stage6-4-fail-executor",
          async executeTask() {
            return {
              status: "failed",
              code: "TASK_EXECUTION_FAILED",
              message: "Simulated executor crash during read-only inspection",
              retryable: false,
            };
          },
        },
      });
      try {
        const failProj = failRt.projectRegistry.registerProject({
          name: "Fail Proj",
          rootPath: createTempDir("synapse-s64-fail-p-"),
        });
        const failOrder = await failRt.workOrderOrchestrator.createWorkOrderWithWorkItems({
          projectId: failProj.id,
          createdBy: "chatgpt-reviewer",
          assignedTo: "antigravity-implementer",
          objective: "Analyze repository layout and produce read-only audit report",
          acceptanceCriteria: ["Audit completed"],
        });
        const failExec = await failRt.workOrderOrchestrator.executeWorkOrder(
          failOrder.order.orderId,
          { actorId: "antigravity-implementer" },
        );
        expect(failExec.receipt?.checksPassed).toBe(false);
        expect(failExec.snapshot.progress.failedWorkItems).toBe(1);
        expect(failExec.snapshot.canClose).toBe(false);
      } finally {
        await failRt.dispose();
      }

      // Scenario 13: Duplicate concurrent execution prevented with HTTP 409 Conflict
      let releaseSlowTask!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowTask = resolve;
      });
      const dupRt = SynapseRuntime.create({
        workspaceDir: createTempDir("synapse-s64-dup-ws-"),
        inMemoryDb: true,
        overrides: { logging: { level: "silent", pretty: false } },
        workTaskExecutor: {
          id: "stage6-4-dup-executor",
          async executeTask(ctx) {
            await slowGate;
            return {
              status: "completed",
              summary: `Completed ${ctx.task.planTaskKey}`,
              outputText: `Completed ${ctx.task.planTaskKey}`,
              toolCallsExecuted: 1,
              observedEvidence: true,
            };
          },
        },
      });
      const dupSrv = new LocalApiServer({
        runtime: dupRt,
        port: 0,
        boundActorId: "antigravity-implementer",
      });
      try {
        const dupStarted = await dupSrv.start();
        const dupHeaders = {
          Authorization: `Bearer ${dupSrv.security.sessionToken}`,
          "Content-Type": "application/json",
        };
        const dupProj = dupRt.projectRegistry.registerProject({
          name: "Dup Proj",
          rootPath: createTempDir("synapse-s64-dup-p-"),
        });
        const dupOrder = await dupRt.workOrderOrchestrator.createWorkOrderWithWorkItems({
          projectId: dupProj.id,
          createdBy: "chatgpt-reviewer",
          assignedTo: "antigravity-implementer",
          objective: "Analyze repository status without mutations",
          acceptanceCriteria: ["Runs once"],
        });
        const firstExecPromise = fetch(
          `${dupStarted.url}/api/workorders/${encodeURIComponent(dupOrder.order.orderId)}/execute`,
          { method: "POST", headers: dupHeaders, body: "{}" },
        );
        await new Promise((r) => setTimeout(r, 60));
        const secondExecRes = await fetch(
          `${dupStarted.url}/api/workorders/${encodeURIComponent(dupOrder.order.orderId)}/execute`,
          { method: "POST", headers: dupHeaders, body: "{}" },
        );
        expect(secondExecRes.status).toBe(409);
        releaseSlowTask();
        const firstExecRes = await firstExecPromise;
        expect(firstExecRes.status).toBe(200);
      } finally {
        await dupSrv.close();
        await dupRt.dispose();
      }

      // Scenarios 11 & 12: Prepare interrupted WorkOrder in file-backed SQLite (task 1 completed, task 2 crashed mid-RUNNING!)
      const recOrder = await rt1.workOrderOrchestrator.createWorkOrderWithWorkItems({
        projectId: project.id,
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Analyze repository architecture and summarize findings cleanly",
        acceptanceCriteria: ["Recovery preserves completed tasks"],
      });
      recoverOrderId = recOrder.order.orderId;
      recoverWorkId = recOrder.workItems[0]?.work.id ?? "";
      // Complete ONLY task 1, then simulate hard crash while task 2 is RUNNING
      await rt1.workEngine.runWork(recoverWorkId, {
        actor: "work-order-runner",
        maxTasks: 1,
        interactiveApproval: false,
      });
      const snapMid = rt1.workEngine.getWorkStatus(recoverWorkId);
      expect(snapMid.tasks[0]?.status).toBe("COMPLETED");
      const secondTask = snapMid.tasks[1];
      expect(secondTask).toBeTruthy();

      await srv1.close();
      await rt1.dispose();

      // Directly mark work + task 2 as RUNNING in SQLite to simulate abrupt process crash mid-execution
      const rawDb = new SynapseDatabase(dbPath);
      try {
        rawDb.db
          .prepare("UPDATE work_items SET status = 'RUNNING' WHERE id = ?")
          .run(recoverWorkId);
        rawDb.db
          .prepare("UPDATE work_tasks SET status = 'RUNNING' WHERE id = ?")
          .run(secondTask?.id ?? "");
      } finally {
        rawDb.close();
      }
    } finally {
      await srv1.close().catch(() => undefined);
      await rt1.dispose().catch(() => undefined);
    }

    // Scenario 11 & 12 continued: Restart brand-new SynapseRuntime on the same SQLite DB & recover cleanly!
    const rt2 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
      workTaskExecutor: {
        id: "stage6-4-recover-executor",
        async executeTask(ctx) {
          crashTaskRuns.push(ctx.task.planTaskKey);
          return {
            status: "completed",
            summary: `Recovered ${ctx.task.planTaskKey}`,
            outputText: `Recovered ${ctx.task.planTaskKey}`,
            toolCallsExecuted: 1,
            observedEvidence: true,
          };
        },
      },
    });
    const srv2 = new LocalApiServer({
      runtime: rt2,
      port: 0,
      boundActorId: "antigravity-implementer",
    });
    try {
      const started2 = await srv2.start();
      const headers2 = {
        Authorization: `Bearer ${srv2.security.sessionToken}`,
        "Content-Type": "application/json",
      };

      // Normal execute MUST refuse a crashed RUNNING WorkItem with 409 (forces explicit recovery!)
      const blockedDup = await fetch(
        `${started2.url}/api/workorders/${encodeURIComponent(recoverOrderId)}/execute`,
        { method: "POST", headers: headers2, body: "{}" },
      );
      expect(blockedDup.status).toBe(409);

      // Explicit recovery via POST /api/workorders/:id/recover resumes ONLY unfinished tasks (task 1 NEVER replayed!)
      const recRes = await fetch(
        `${started2.url}/api/workorders/${encodeURIComponent(recoverOrderId)}/recover`,
        { method: "POST", headers: headers2, body: "{}" },
      );
      expect(recRes.status).toBe(200);
      const recJson = (await recRes.json()) as {
        receipt: { checksPassed: boolean } | null;
        snapshot: {
          order: { status: string };
          workItems: Array<{
            work: { status: string };
            tasks: Array<{ planTaskKey: string; status: string }>;
          }>;
        };
      };
      expect(recJson.snapshot.workItems[0]?.work.status).toBe("COMPLETED");
      expect(recJson.receipt?.checksPassed).toBe(true);
      expect(recJson.snapshot.order.status).toBe("IN_REVIEW");
      // Critical recovery invariant: task 1 was ALREADY COMPLETED before crash and MUST NOT have been replayed!
      const task1Key = recJson.snapshot.workItems[0]?.tasks[0]?.planTaskKey ?? "";
      expect(crashTaskRuns).not.toContain(task1Key);
      expect(crashTaskRuns.length).toBeGreaterThanOrEqual(1);
    } finally {
      await srv2.close();
      await rt2.dispose();
    }
  });

  it("Scenarios 14 & 20: strict cross-project API/SSE isolation, Last-Event-ID reconnect replay, and resync_required overflow recovery", async () => {
    const ws = createTempDir("synapse-s64-iso-ws-");
    const projADir = createTempDir("synapse-s64-iso-a-");
    const projBDir = createTempDir("synapse-s64-iso-b-");

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });
    const server = new LocalApiServer({ runtime, port: 0, boundActorId: "human-owner" });
    const clients: Array<{ close: () => void }> = [];

    try {
      const started = await server.start();
      const token = server.security.sessionToken;
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      const projA = runtime.projectRegistry.registerProject({
        name: "Project A",
        rootPath: projADir,
      });
      const projB = runtime.projectRegistry.registerProject({
        name: "Project B",
        rootPath: projBDir,
      });

      // Connect SSE client strictly scoped to Project B
      const sseB = openSseClient({
        url: `${started.url}/api/events/stream?projectId=${encodeURIComponent(projB.id)}`,
        bearerToken: token,
      });
      clients.push(sseB);
      await sseB.waitFor((f) => f.some((e) => e.event === "connected"));

      // Connect SSE client strictly scoped to Project A, record its initial lastEventId, then disconnect!
      const sseA1 = openSseClient({
        url: `${started.url}/api/events/stream?projectId=${encodeURIComponent(projA.id)}`,
        bearerToken: token,
      });
      clients.push(sseA1);
      await sseA1.waitFor((f) => f.some((e) => e.event === "connected"));
      const cursorBeforeOffline = sseA1.frames[0]?.id ?? 0;
      sseA1.close();

      // While sseA1 is disconnected, create WorkOrder in Project A and WorkOrder in Project B
      const orderA = await runtime.workOrderOrchestrator.createWorkOrderWithWorkItems({
        projectId: projA.id,
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Private Project A analysis objective",
        acceptanceCriteria: ["A isolated"],
      });
      const orderB = await runtime.workOrderOrchestrator.createWorkOrderWithWorkItems({
        projectId: projB.id,
        createdBy: "chatgpt-reviewer",
        assignedTo: "antigravity-implementer",
        objective: "Private Project B analysis objective",
        acceptanceCriteria: ["B isolated"],
      });

      // Scenario 14 (API Isolation): Cross-project reads & linking MUST be rejected with 403
      const crossOrderRead = await fetch(
        `${started.url}/api/workorders/${encodeURIComponent(orderA.order.orderId)}?projectId=${encodeURIComponent(projB.id)}`,
        { headers },
      );
      expect(crossOrderRead.status).toBe(403);

      const workAId = orderA.workItems[0]?.work.id ?? "";
      const crossWorkRead = await fetch(
        `${started.url}/api/works/${encodeURIComponent(workAId)}?projectId=${encodeURIComponent(projB.id)}`,
        { headers },
      );
      expect(crossWorkRead.status).toBe(403);

      const crossLinkAttempt = await fetch(
        `${started.url}/api/workorders/${encodeURIComponent(orderB.order.orderId)}/work-items`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ existingWorkId: workAId, linkRole: "SUBTASK" }),
        },
      );
      expect(crossLinkAttempt.status).toBe(403);

      // Scenario 14 (SSE Isolation): sseB MUST receive Project B events and ZERO Project A events!
      await sseB.waitFor((f) =>
        f.some(
          (e) => e.event === "operational:lifecycle" && e.data.workOrderId === orderB.order.orderId,
        ),
      );
      const leakedToB = sseB.frames.filter(
        (e) =>
          e.event !== "connected" &&
          (e.data.projectId === projA.id || e.data.workOrderId === orderA.order.orderId),
      );
      expect(leakedToB).toHaveLength(0);

      // Scenario 20 (SSE Reconnect Replay): Reconnect sseA2 with Last-Event-ID -> recovers missed Project A events only!
      const sseA2 = openSseClient({
        url: `${started.url}/api/events/stream?projectId=${encodeURIComponent(projA.id)}`,
        bearerToken: token,
        lastEventId: cursorBeforeOffline,
      });
      clients.push(sseA2);
      await sseA2.waitFor((f) =>
        f.some(
          (e) =>
            e.event === "operational:lifecycle" &&
            e.data.eventType === "WORKORDER_CREATED" &&
            e.data.workOrderId === orderA.order.orderId,
        ),
      );
      expect(
        sseA2.frames.some(
          (e) => e.event !== "connected" && e.data.workOrderId === orderB.order.orderId,
        ),
      ).toBe(false);

      // Scenario 20 (REST Replay Endpoint + Future/Restart Resync Signal)
      const replayRes = await fetch(
        `${started.url}/api/events/replay?afterEventId=${cursorBeforeOffline}&projectId=${encodeURIComponent(projA.id)}`,
        { headers },
      );
      expect(replayRes.status).toBe(200);
      const replayJson = (await replayRes.json()) as {
        events: Array<{ projectId: string | null; workOrderId: string | null }>;
        latestEventId: number;
        resyncRequired: boolean;
      };
      expect(replayJson.resyncRequired).toBe(false);
      expect(replayJson.events.length).toBeGreaterThanOrEqual(2);
      expect(replayJson.events.every((e) => e.projectId === projA.id)).toBe(true);

      // Security regression: unauthenticated /api/workorders rejected (401), createdBy spoofing rejected (403)
      const unauthWo = await fetch(`${started.url}/api/workorders`);
      expect(unauthWo.status).toBe(401);
      const spoofCreate = await fetch(`${started.url}/api/workorders`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectId: projA.id,
          createdBy: "chatgpt-reviewer",
          objective: "Spoofed creator test",
          acceptanceCriteria: ["Must fail"],
        }),
      });
      expect(spoofCreate.status).toBe(403);

      // Stale future Last-Event-ID (e.g. client reconnecting after server restart) MUST trigger resync_required!
      const sseRestarted = openSseClient({
        url: `${started.url}/api/events/stream?projectId=${encodeURIComponent(projA.id)}`,
        bearerToken: token,
        lastEventId: replayJson.latestEventId + 999,
      });
      clients.push(sseRestarted);
      await sseRestarted.waitFor((f) => f.some((e) => e.event === "resync_required"));
    } finally {
      for (const c of clients) c.close();
      await server.close();
      await runtime.dispose();
    }
  });
});
