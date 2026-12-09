import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkError } from "../../src/kernel/errors.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-appr-center-"): string {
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

describe("ApprovalCenter — Persistent Human-in-the-Loop Governance", () => {
  it("records pending approvals when work blocks for human approval, prevents self-approval, and propagates approval decisions", async () => {
    const ws = createTempDir("synapse-ac-ws-");
    const projectDir = createTempDir("synapse-ac-proj-");

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const proj = runtime.projectRegistry.registerProject({
        name: "Gov Project",
        rootPath: projectDir,
      });

      const work = runtime.workEngine.createWork({
        projectId: proj.id,
        title: "Mutating task governance",
        objective: "Implement a new helper module in the project.",
      });
      await runtime.workEngine.planWork(work.id);

      // Simulate deferred approval gate via non-interactive run on a task requiring approval
      const tasks = runtime.workRepository.listTasksByWork(work.id);
      const mutTask = tasks.find((t) => t.requiresApproval);
      if (!mutTask) {
        throw new Error("Expected a task requiring approval");
      }

      const approval = runtime.approvalCenter.requestApproval({
        workId: work.id,
        taskId: mutTask.id,
        projectId: proj.id,
        operation: `work.task:${mutTask.planTaskKey}`,
        affectedResources: [projectDir],
        expectedImpact: "Writes files inside authorized project",
        reason: "Side-effecting task requires explicit human approval",
        requestedBy: "work-engine",
      });

      expect(approval.status).toBe("PENDING");
      expect(runtime.approvalCenter.listPending(proj.id)).toHaveLength(1);

      // Security invariant: actor cannot approve its own request!
      expect(() =>
        runtime.approvalCenter.decide({
          approvalId: approval.id,
          decision: "APPROVED",
          decidedBy: "work-engine",
        }),
      ).toThrow(WorkError);

      // Security invariant: unregistered actors cannot approve requests
      expect(() =>
        runtime.approvalCenter.decide({
          approvalId: approval.id,
          decision: "APPROVED",
          decidedBy: "unregistered-reviewer",
        }),
      ).toThrow();

      // Registered distinct HUMAN operator approves cleanly
      const resolved = runtime.approvalCenter.decide({
        approvalId: approval.id,
        decision: "APPROVED",
        decidedBy: "human-owner",
        note: "Reviewed scope and constraints",
      });
      expect(resolved.status).toBe("APPROVED");
      expect(resolved.decidedBy).toBe("human-owner");
      expect(runtime.approvalCenter.listPending(proj.id)).toHaveLength(0);
    } finally {
      runtime.close();
    }
  });
});
