import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeToolCallArgsDigest } from "../../src/modules/agent-gateway/index.js";
import {
  SqliteAuditRepository,
  SqliteSessionRepository,
  SqliteTaskRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-storage-test-"): string {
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

describe("SynapseDatabase and repositories", () => {
  it("runs migrations idempotently and stores/queries tasks and audit events", () => {
    const database = new SynapseDatabase(":memory:");
    try {
      const taskRepo = new SqliteTaskRepository(database.db);
      const auditRepo = new SqliteAuditRepository(database.db);

      const now = new Date().toISOString();
      taskRepo.create({
        id: "task-1",
        sessionId: null,
        actor: "cli-user",
        toolName: "shell.exec",
        category: "shell",
        workingDirectory: "C:\\workspace",
        status: "PENDING",
        policyLevel: "AUTO",
        approvalStatus: "not_required",
        exitCode: null,
        durationMs: null,
        errorSummary: null,
        createdAt: now,
        updatedAt: now,
      });

      const found = taskRepo.findById("task-1");
      expect(found?.status).toBe("PENDING");
      if (!found) {
        throw new Error("Expected task-1 to exist");
      }

      taskRepo.update({
        ...found,
        status: "COMPLETED",
        exitCode: 0,
        durationMs: 42,
        updatedAt: new Date().toISOString(),
      });

      expect(taskRepo.findById("task-1")?.status).toBe("COMPLETED");
      expect(taskRepo.listRecent(10)).toHaveLength(1);

      auditRepo.append({
        id: "audit-1",
        timestampUtc: now,
        sessionId: null,
        taskId: "task-1",
        actor: "cli-user",
        operation: "shell.exec",
        category: "shell",
        sanitizedInput: JSON.stringify({ command: "Get-Location" }),
        workingDirectory: "C:\\workspace",
        policyLevel: "AUTO",
        policyDecision: "AUTO",
        approvalStatus: "not_required",
        approvedBy: null,
        exitCode: 0,
        durationMs: 42,
        status: "COMPLETED",
        errorSummary: null,
      });

      const events = auditRepo.query({ taskId: "task-1" });
      expect(events).toHaveLength(1);
      expect(events[0]?.operation).toBe("shell.exec");
      expect(events[0]?.exitCode).toBe(0);
    } finally {
      database.close();
    }
  });

  it("persists agent sessions, protocol steps and tool call SHA-256 args_digest/indeterminate states", () => {
    const database = new SynapseDatabase(":memory:");
    try {
      const sessionRepo = new SqliteSessionRepository(database.db);
      const now = new Date().toISOString();

      sessionRepo.createSession({
        id: "sess-1",
        provider: "gemini",
        model: "gemini-3.8-flash",
        workspaceDir: "C:\\workspace",
        status: "ACTIVE",
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalThoughtTokens: 0,
        totalTokens: 0,
        iterationCount: 0,
        toolCallCount: 0,
        createdAt: now,
        updatedAt: now,
      });

      sessionRepo.appendSteps([
        {
          id: "step-1",
          sessionId: "sess-1",
          sequence: 1,
          cycleId: 1,
          stepType: "user_input",
          payloadJson: JSON.stringify({
            type: "user_input",
            content: [{ type: "text", text: "Hello" }],
          }),
          estimatedChars: 5,
          createdAt: now,
        },
        {
          id: "step-2",
          sessionId: "sess-1",
          sequence: 2,
          cycleId: 1,
          stepType: "thought",
          payloadJson: JSON.stringify({
            type: "thought",
            signature: "opaque_crypto_sig_Bearer_12345678==",
          }),
          estimatedChars: 40,
          createdAt: now,
        },
      ]);

      const steps = sessionRepo.listSessionSteps("sess-1");
      expect(steps).toHaveLength(2);
      expect(steps[1]?.payloadJson).toContain("opaque_crypto_sig_Bearer_12345678==");

      const digest = computeToolCallArgsDigest({ path: "README.md" });
      expect(digest).toMatch(/^[a-f0-9]{64}$/);

      sessionRepo.createToolCall({
        sessionId: "sess-1",
        callId: "call-abc",
        taskId: "task-xyz",
        toolName: "file.read",
        apiFunctionName: "file__read",
        argsDigest: digest,
        status: "IN_PROGRESS",
        isError: false,
        sanitizedResultJson: null,
        createdAt: now,
        updatedAt: now,
      });

      const persistedCall = sessionRepo.findToolCall("sess-1", "call-abc");
      expect(persistedCall?.status).toBe("IN_PROGRESS");
      expect(persistedCall?.argsDigest).toBe(digest);

      const marked = sessionRepo.markInProgressToolCallsIndeterminate("sess-1");
      expect(marked).toBe(1);
      expect(sessionRepo.findToolCall("sess-1", "call-abc")?.status).toBe("INDETERMINATE");
    } finally {
      database.close();
    }
  });

  it.runIf(process.platform === "win32")(
    "enforces restrictive Windows NTFS DACLs via icacls on .synapse, synapse.db, WAL, SHM and journal files",
    () => {
      const ws = createTempDir("synapse-win-dacl-");
      // Simulate a permissive parent workspace directory by granting BUILTIN\Users (*S-1-5-32-545) inheritable read access
      execFileSync("icacls.exe", [ws, "/grant", "*S-1-5-32-545:(OI)(CI)R"], {
        stdio: "ignore",
        windowsHide: true,
      });

      const dbPath = path.join(ws, ".synapse", "synapse.db");
      const synDir = path.dirname(dbPath);
      const database = new SynapseDatabase(dbPath);

      try {
        // Trigger WAL & SHM creation by writing a session record
        const sessionRepo = new SqliteSessionRepository(database.db);
        const now = new Date().toISOString();
        sessionRepo.createSession({
          id: "s-acl",
          provider: "gemini",
          model: "gemini-3.8-flash",
          workspaceDir: ws,
          status: "ACTIVE",
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalThoughtTokens: 0,
          totalTokens: 0,
          iterationCount: 0,
          toolCallCount: 0,
          createdAt: now,
          updatedAt: now,
        });

        // Also create a simulated SQLite rollback journal file inside .synapse to verify inheritance on new files
        const journalPath = `${dbPath}-journal`;
        fs.writeFileSync(journalPath, "sqlite-journal", "utf8");

        const currentUser = os.userInfo().username.toLowerCase();
        const targets = [synDir, dbPath, `${dbPath}-wal`, `${dbPath}-shm`, journalPath];

        for (const target of targets) {
          expect(fs.existsSync(target)).toBe(true);
          const rawAcl = execFileSync("icacls.exe", [target], {
            encoding: "utf8",
            windowsHide: true,
          });

          // Extract ACE lines (lines containing PRINCIPAL:(PERMS))
          const aceLines = rawAcl
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.includes(":("));

          // Exactly 3 principals must be present: current owner user, SYSTEM/SISTEMA, and Administrators/Administradores
          expect(aceLines).toHaveLength(3);

          for (const ace of aceLines) {
            const lower = ace.toLowerCase();
            const isOwner = lower.includes(currentUser);
            const isSystem = lower.includes("system") || lower.includes("sistema");
            const isAdmins = lower.includes("administrators") || lower.includes("administradores");

            expect(isOwner || isSystem || isAdmins).toBe(true);
            // Must never inherit BUILTIN\Users / Usuários or other local users
            expect(lower).not.toMatch(/\\(?:users|usu[aá]rios):/);
          }
        }
      } finally {
        database.close();
      }
    },
  );
});
