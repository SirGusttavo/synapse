import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/program.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-mem-cli-"): string {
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

async function execCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["node", "synapse", ...args], {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
  });
  return { code, stdout, stderr };
}

describe("Integration — synapse memory CLI (list, search, show, add, update, invalidate, export)", () => {
  it("supports full memory CRUD, search, secret redaction, project isolation, invalidation, and markdown/json export", async () => {
    const ws = createTempDir("synapse-mem-state-");
    const projADir = createTempDir("synapse-mem-a-");
    const projBDir = createTempDir("synapse-mem-b-");

    const addA = await execCli([
      "project",
      "add",
      projADir,
      "-n",
      "Mem Project A",
      "-w",
      ws,
      "--json",
    ]);
    const projA = JSON.parse(addA.stdout) as { id: string };

    const addB = await execCli([
      "project",
      "add",
      projBDir,
      "-n",
      "Mem Project B",
      "-w",
      ws,
      "--json",
    ]);
    const projB = JSON.parse(addB.stdout) as { id: string };

    // 1. memory add (with secret that MUST be redacted)
    const createdRes = await execCli([
      "memory",
      "add",
      "-p",
      projA.id,
      "--category",
      "TECHNICAL_DECISIONS",
      "-t",
      "SQLite WAL choice",
      "--content",
      "Use WAL mode and never expose api_key=AIzaSySecretKey12345678901234",
      "--origin",
      "OBSERVED",
      "--source",
      "docs:adr-004",
      "-w",
      ws,
      "--json",
    ]);
    expect(createdRes.code).toBe(0);
    const created = JSON.parse(createdRes.stdout) as { id: string; content: string };
    expect(created.content).toContain("[REDACTED]");
    expect(created.content).not.toContain("AIzaSySecretKey12345678901234");

    // 2. memory list & search (strictly isolated to Project A)
    const listA = await execCli(["memory", "list", "-p", projA.id, "-w", ws, "--json"]);
    expect(listA.code).toBe(0);
    expect(JSON.parse(listA.stdout)).toHaveLength(1);

    const listB = await execCli(["memory", "list", "-p", projB.id, "-w", ws, "--json"]);
    expect(listB.code).toBe(0);
    expect(JSON.parse(listB.stdout)).toHaveLength(0);

    const searchA = await execCli(["memory", "search", "WAL", "-p", projA.id, "-w", ws, "--json"]);
    expect(searchA.code).toBe(0);
    expect(JSON.parse(searchA.stdout)).toHaveLength(1);

    // 3. memory show (cannot read Project A memory from Project B)
    const showA = await execCli(["memory", "show", created.id, "-p", projA.id, "-w", ws, "--json"]);
    expect(showA.code).toBe(0);
    expect((JSON.parse(showA.stdout) as { id: string }).id).toBe(created.id);

    const showCross = await execCli(["memory", "show", created.id, "-p", projB.id, "-w", ws]);
    expect(showCross.code).toBe(1);

    // 4. memory update
    const updatedRes = await execCli([
      "memory",
      "update",
      created.id,
      "-p",
      projA.id,
      "-t",
      "SQLite WAL + CAS",
      "-w",
      ws,
      "--json",
    ]);
    expect(updatedRes.code).toBe(0);
    expect((JSON.parse(updatedRes.stdout) as { title: string }).title).toBe("SQLite WAL + CAS");

    // 5. memory export (markdown & json)
    const exportMd = await execCli(["memory", "export", "-p", projA.id, "-w", ws]);
    expect(exportMd.code).toBe(0);
    expect(exportMd.stdout).toContain("SQLite WAL + CAS");

    const exportJson = await execCli([
      "memory",
      "export",
      "-p",
      projA.id,
      "--format",
      "json",
      "-w",
      ws,
    ]);
    expect(exportJson.code).toBe(0);
    expect((JSON.parse(exportJson.stdout) as { count: number }).count).toBe(1);

    // 6. memory invalidate
    const invRes = await execCli([
      "memory",
      "invalidate",
      created.id,
      "-p",
      projA.id,
      "--reason",
      "Replaced by newer ADR",
      "-w",
      ws,
      "--json",
    ]);
    expect(invRes.code).toBe(0);
    expect((JSON.parse(invRes.stdout) as { status: string }).status).toBe("INVALIDATED");

    const listActiveAfter = await execCli(["memory", "list", "-p", projA.id, "-w", ws, "--json"]);
    expect(JSON.parse(listActiveAfter.stdout)).toHaveLength(0);

    const listAllAfter = await execCli([
      "memory",
      "list",
      "-p",
      projA.id,
      "--status",
      "ALL",
      "-w",
      ws,
      "--json",
    ]);
    expect(JSON.parse(listAllAfter.stdout)).toHaveLength(1);
  });
});
