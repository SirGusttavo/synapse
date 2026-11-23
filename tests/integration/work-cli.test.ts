import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/program.js";
import type {
  IAgentProvider,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-work-cli-"): string {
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

function createMockProvider(): IAgentProvider {
  let count = 0;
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
    async generateInteraction(_req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
      count += 1;
      const text = `CLI mock task execution #${count} completed cleanly.`;
      return {
        interactionId: `cli-int-${count}`,
        status: "completed",
        outputText: text,
        toolCalls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
        usage: { inputTokens: 10, outputTokens: 8, thoughtTokens: 0, totalTokens: 18 },
      };
    },
  };
}

async function execCli(
  args: string[],
  provider?: IAgentProvider,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["node", "synapse", ...args], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    agentProvider: provider,
  });
  return { code, stdout, stderr };
}

describe("Integration — CLI project & work management flow (synthetic project)", () => {
  it("runs full CLI flow: project add/list/show -> work create/plan/status/run/pause/resume/show/history/list -> project archive", async () => {
    const synapseWs = createTempDir("synapse-cli-state-");
    const projectDir = createTempDir("synapse-cli-synth-proj-");
    fs.writeFileSync(path.join(projectDir, "README.md"), "# Synthetic CLI Project\n", "utf8");

    const provider = createMockProvider();

    // 1. project add
    const addRes = await execCli([
      "project",
      "add",
      projectDir,
      "-n",
      "Synthetic CLI App",
      "-d",
      "Isolated synthetic test project",
      "--stack",
      "typescript",
      "-w",
      synapseWs,
      "--json",
    ]);
    expect(addRes.code).toBe(0);
    const project = JSON.parse(addRes.stdout) as { id: string; status: string };
    expect(project.status).toBe("ACTIVE");

    // 2. project list & show
    const listProj = await execCli(["project", "list", "-w", synapseWs, "--json"]);
    expect(listProj.code).toBe(0);
    expect(JSON.parse(listProj.stdout)).toHaveLength(1);

    const showProj = await execCli(["project", "show", project.id, "-w", synapseWs, "--json"]);
    expect(showProj.code).toBe(0);
    expect(
      (JSON.parse(showProj.stdout) as { directoryCheck: { valid: boolean } }).directoryCheck.valid,
    ).toBe(true);

    // 3. work create
    const createWork = await execCli([
      "work",
      "create",
      "-p",
      project.id,
      "-t",
      "Synthetic audit",
      "-o",
      "Analyze synthetic project structure, documentation, and produce a prioritized plan.",
      "--priority",
      "HIGH",
      "-w",
      synapseWs,
      "--json",
    ]);
    expect(createWork.code).toBe(0);
    const work = JSON.parse(createWork.stdout) as { id: string; status: string };
    expect(work.status).toBe("DRAFT");

    // 4. work plan
    const planWork = await execCli([
      "work",
      "plan",
      work.id,
      "--constraint",
      "read-only",
      "-w",
      synapseWs,
      "--json",
    ]);
    expect(planWork.code).toBe(0);
    const planned = JSON.parse(planWork.stdout) as {
      work: { status: string };
      tasks: Array<{ id: string }>;
    };
    expect(planned.work.status).toBe("READY");
    expect(planned.tasks.length).toBeGreaterThanOrEqual(3);

    // 5. work run --max-tasks 1 -> PAUSED after 1 task
    const runOne = await execCli(
      [
        "work",
        "run",
        work.id,
        "--max-tasks",
        "1",
        "--provider",
        "mock-local",
        "-w",
        synapseWs,
        "--json",
      ],
      provider,
    );
    expect(runOne.code).toBe(0);
    const afterOne = JSON.parse(runOne.stdout) as {
      work: { status: string };
      report: { completedTasks: number };
    };
    expect(afterOne.work.status).toBe("PAUSED");
    expect(afterOne.report.completedTasks).toBe(1);

    // 6. work status
    const statusRes = await execCli(["work", "status", work.id, "-w", synapseWs, "--json"]);
    expect(statusRes.code).toBe(0);
    expect((JSON.parse(statusRes.stdout) as { status: string }).status).toBe("PAUSED");

    // 7. work resume -> finishes remaining tasks cleanly
    const resumeRes = await execCli(
      ["work", "resume", work.id, "--provider", "mock-local", "-w", synapseWs, "--json"],
      provider,
    );
    expect(resumeRes.code).toBe(0);
    const resumed = JSON.parse(resumeRes.stdout) as {
      snapshot: {
        work: { status: string };
        report: { completedTasks: number; totalTasks: number };
      };
    };
    expect(resumed.snapshot.work.status).toBe("COMPLETED");
    expect(resumed.snapshot.report.completedTasks).toBe(resumed.snapshot.report.totalTasks);

    // 8. work show, history, list
    const showWork = await execCli(["work", "show", work.id, "-w", synapseWs]);
    expect(showWork.code).toBe(0);
    expect(showWork.stdout).toContain("COMPLETED");

    const historyRes = await execCli(["work", "history", work.id, "-w", synapseWs, "--json"]);
    expect(historyRes.code).toBe(0);
    const history = JSON.parse(historyRes.stdout) as Array<{ eventType: string }>;
    expect(history.some((e) => e.eventType === "WORK_CREATED")).toBe(true);
    expect(history.some((e) => e.eventType === "WORK_COMPLETED")).toBe(true);

    const listWorks = await execCli(["work", "list", "-p", project.id, "-w", synapseWs, "--json"]);
    expect(listWorks.code).toBe(0);
    expect(JSON.parse(listWorks.stdout)).toHaveLength(1);

    // 9. work create + pause + cancel flow
    const w2Res = await execCli([
      "work",
      "create",
      "-p",
      project.id,
      "-t",
      "Cancelable work",
      "-o",
      "Inspect files and pause before cancelling.",
      "-w",
      synapseWs,
      "--json",
    ]);
    const w2 = JSON.parse(w2Res.stdout) as { id: string };
    await execCli(["work", "plan", w2.id, "-w", synapseWs]);
    const pauseRes = await execCli(["work", "pause", w2.id, "-w", synapseWs, "--json"]);
    expect(pauseRes.code).toBe(0);
    expect((JSON.parse(pauseRes.stdout) as { status: string }).status).toBe("PAUSED");

    const cancelRes = await execCli(["work", "cancel", w2.id, "-w", synapseWs, "--json"]);
    expect(cancelRes.code).toBe(0);
    expect((JSON.parse(cancelRes.stdout) as { status: string }).status).toBe("CANCELLED");

    // 10. project archive
    const archRes = await execCli(["project", "archive", project.id, "-w", synapseWs, "--json"]);
    expect(archRes.code).toBe(0);
    expect((JSON.parse(archRes.stdout) as { status: string }).status).toBe("ARCHIVED");

    // Verify synthetic project directory itself was NEVER polluted by SYNAPSE's SQLite DB
    expect(fs.existsSync(path.join(projectDir, ".synapse"))).toBe(false);
    expect(fs.existsSync(path.join(synapseWs, ".synapse", "synapse.db"))).toBe(true);
  });
});
