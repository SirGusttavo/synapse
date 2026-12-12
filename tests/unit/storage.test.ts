import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StorageError } from "../../src/kernel/errors.js";
import { computeToolCallArgsDigest } from "../../src/modules/agent-gateway/index.js";
import {
  ALL_MIGRATIONS,
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  isSqliteBusyError,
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

  it("configures PRAGMA busy_timeout, applies ordered migrations [1..19], and creates indexes", () => {
    expect(ALL_MIGRATIONS.map((m) => m.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    ]);

    const database = new SynapseDatabase(":memory:");
    try {
      const busyRow = database.db.prepare("PRAGMA busy_timeout").get() as {
        timeout?: number;
        busy_timeout?: number;
      };
      const configuredTimeout = busyRow.timeout ?? busyRow.busy_timeout;
      expect(configuredTimeout).toBe(DEFAULT_SQLITE_BUSY_TIMEOUT_MS);
      expect(database.busyTimeoutMs).toBe(5_000);

      const appliedRows = database.db
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC")
        .all() as Array<{ version: number; name: string }>;
      expect(appliedRows.map((r) => r.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
      ]);

      const indexRows = database.db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string; tbl_name: string }>;
      const indexNames = new Set(indexRows.map((r) => r.name));
      expect(indexNames.has("idx_tasks_session_id")).toBe(true);
      expect(indexNames.has("idx_audit_session_id")).toBe(true);
      expect(indexNames.has("idx_projects_status")).toBe(true);
      expect(indexNames.has("idx_work_items_project_status")).toBe(true);
      expect(indexNames.has("idx_work_tasks_work_seq")).toBe(true);
      expect(indexNames.has("idx_memory_project_status_cat")).toBe(true);
      expect(indexNames.has("idx_provider_configs_enabled")).toBe(true);
      expect(indexNames.has("idx_work_approvals_status")).toBe(true);
      expect(indexNames.has("idx_schedules_status_next")).toBe(true);
      expect(indexNames.has("idx_knowledge_items_updated")).toBe(true);
      expect(indexNames.has("idx_daily_briefings_created")).toBe(true);
      expect(indexNames.has("idx_model_telemetry_profile")).toBe(true);
      expect(indexNames.has("idx_media_assets_sha256")).toBe(true);
      expect(indexNames.has("idx_knowledge_embeddings_status")).toBe(true);
      expect(indexNames.has("idx_cu_actions_session")).toBe(true);
      expect(indexNames.has("idx_work_order_work_items_order")).toBe(true);
      expect(indexNames.has("idx_work_order_work_items_work")).toBe(true);
      expect(indexNames.has("idx_model_catalog_provider")).toBe(true);
      expect(indexNames.has("idx_ai_accounting_project")).toBe(true);
      expect(indexNames.has("idx_agent_profiles_role")).toBe(true);
      expect(indexNames.has("idx_orchestration_runs_workorder")).toBe(true);
      expect(indexNames.has("idx_orchestration_checkpoints_run")).toBe(true);
      expect(indexNames.has("idx_orchestration_handoffs_run")).toBe(true);
      expect(indexNames.has("idx_pcm_provider")).toBe(true);
      expect(indexNames.has("idx_pcm_verified")).toBe(true);
      expect(indexNames.has("idx_meh_model_cat")).toBe(true);
      expect(indexNames.has("idx_meh_run")).toBe(true);
      expect(indexNames.has("idx_mii_model")).toBe(true);
    } finally {
      database.close();
    }

    const customDb = new SynapseDatabase(":memory:", ALL_MIGRATIONS, { busyTimeoutMs: 1234 });
    try {
      const busyRow = customDb.db.prepare("PRAGMA busy_timeout").get() as {
        timeout?: number;
        busy_timeout?: number;
      };
      expect(busyRow.timeout ?? busyRow.busy_timeout).toBe(1234);
    } finally {
      customDb.close();
    }
  });

  it("filters audit events by sessionId via AuditQueryFilter", () => {
    const database = new SynapseDatabase(":memory:");
    try {
      const auditRepo = new SqliteAuditRepository(database.db);
      const now = new Date().toISOString();

      auditRepo.append({
        id: "audit-s1",
        timestampUtc: now,
        sessionId: "session-alpha",
        taskId: "task-a",
        actor: "agent",
        operation: "file.read",
        category: "file",
        sanitizedInput: "{}",
        workingDirectory: "C:\\workspace",
        policyLevel: "AUTO",
        policyDecision: "AUTO",
        approvalStatus: "not_required",
        approvedBy: null,
        exitCode: 0,
        durationMs: 10,
        status: "COMPLETED",
        errorSummary: null,
      });

      auditRepo.append({
        id: "audit-s2",
        timestampUtc: now,
        sessionId: "session-beta",
        taskId: "task-b",
        actor: "agent",
        operation: "git.status",
        category: "git",
        sanitizedInput: "{}",
        workingDirectory: "C:\\workspace",
        policyLevel: "AUTO",
        policyDecision: "AUTO",
        approvalStatus: "not_required",
        approvedBy: null,
        exitCode: 0,
        durationMs: 12,
        status: "COMPLETED",
        errorSummary: null,
      });

      const alphaEvents = auditRepo.query({ sessionId: "session-alpha" });
      expect(alphaEvents).toHaveLength(1);
      expect(alphaEvents[0]?.id).toBe("audit-s1");

      const betaEvents = auditRepo.query({ sessionId: "session-beta", operation: "git.status" });
      expect(betaEvents).toHaveLength(1);
      expect(betaEvents[0]?.id).toBe("audit-s2");

      const emptyEvents = auditRepo.query({ sessionId: "session-unknown" });
      expect(emptyEvents).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it("reopens an existing file-backed database idempotently without losing state or re-running migrations", () => {
    const dir = createTempDir("synapse-reopen-");
    const dbPath = path.join(dir, ".synapse", "synapse.db");
    const now = new Date().toISOString();

    const firstOpen = new SynapseDatabase(dbPath);
    try {
      const taskRepo = new SqliteTaskRepository(firstOpen.db);
      const auditRepo = new SqliteAuditRepository(firstOpen.db);
      taskRepo.create({
        id: "task-persist-1",
        sessionId: "sess-persist-1",
        actor: "cli-user",
        toolName: "file.read",
        category: "file",
        workingDirectory: dir,
        status: "COMPLETED",
        policyLevel: "AUTO",
        approvalStatus: "not_required",
        exitCode: 0,
        durationMs: 5,
        errorSummary: null,
        createdAt: now,
        updatedAt: now,
      });
      auditRepo.append({
        id: "audit-persist-1",
        timestampUtc: now,
        sessionId: "sess-persist-1",
        taskId: "task-persist-1",
        actor: "cli-user",
        operation: "file.read",
        category: "file",
        sanitizedInput: "{}",
        workingDirectory: dir,
        policyLevel: "AUTO",
        policyDecision: "AUTO",
        approvalStatus: "not_required",
        approvedBy: null,
        exitCode: 0,
        durationMs: 5,
        status: "COMPLETED",
        errorSummary: null,
      });
    } finally {
      firstOpen.close();
    }

    const secondOpen = new SynapseDatabase(dbPath);
    try {
      const taskRepo = new SqliteTaskRepository(secondOpen.db);
      const auditRepo = new SqliteAuditRepository(secondOpen.db);

      expect(taskRepo.findById("task-persist-1")?.sessionId).toBe("sess-persist-1");
      expect(auditRepo.query({ sessionId: "sess-persist-1" })).toHaveLength(1);

      const migrationCount = secondOpen.db
        .prepare("SELECT COUNT(*) as count FROM schema_migrations")
        .get() as { count: number };
      expect(migrationCount.count).toBe(ALL_MIGRATIONS.length);
    } finally {
      secondOpen.close();
    }
  });

  it("handles concurrent connections cleanly and surfaces SQLITE_BUSY inside StorageError when write lock exceeds busy_timeout", () => {
    const dir = createTempDir("synapse-busy-");
    const dbPath = path.join(dir, ".synapse", "synapse.db");
    const now = new Date().toISOString();

    const db1 = new SynapseDatabase(dbPath, ALL_MIGRATIONS, { busyTimeoutMs: 500 });
    const db2 = new SynapseDatabase(dbPath, ALL_MIGRATIONS, { busyTimeoutMs: 50 });

    try {
      const repo1 = new SqliteTaskRepository(db1.db);
      const repo2 = new SqliteTaskRepository(db2.db);

      // Interleaved writes across two open connections succeed in WAL mode
      repo1.create({
        id: "task-c1",
        sessionId: null,
        actor: "conn-1",
        toolName: "file.read",
        category: "file",
        workingDirectory: dir,
        status: "COMPLETED",
        policyLevel: "AUTO",
        approvalStatus: "not_required",
        exitCode: 0,
        durationMs: 1,
        errorSummary: null,
        createdAt: now,
        updatedAt: now,
      });
      repo2.create({
        id: "task-c2",
        sessionId: null,
        actor: "conn-2",
        toolName: "file.read",
        category: "file",
        workingDirectory: dir,
        status: "COMPLETED",
        policyLevel: "AUTO",
        approvalStatus: "not_required",
        exitCode: 0,
        durationMs: 1,
        errorSummary: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(repo1.findById("task-c2")?.actor).toBe("conn-2");

      // Hold an explicit write lock on db1 so db2 exceeds its 50ms busy_timeout
      db1.db.exec("BEGIN IMMEDIATE");
      try {
        let caught: unknown;
        try {
          repo2.create({
            id: "task-blocked",
            sessionId: null,
            actor: "conn-2",
            toolName: "file.write",
            category: "file",
            workingDirectory: dir,
            status: "PENDING",
            policyLevel: "CONDITIONAL",
            approvalStatus: "not_required",
            exitCode: null,
            durationMs: null,
            errorSummary: null,
            createdAt: now,
            updatedAt: now,
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(StorageError);
        const storageErr = caught as StorageError;
        expect(storageErr.details?.sqliteBusy).toBe(true);
        expect(isSqliteBusyError(storageErr.cause)).toBe(true);
      } finally {
        db1.db.exec("ROLLBACK");
      }

      // After lock release, db2 writes succeed again
      repo2.create({
        id: "task-after-unlock",
        sessionId: null,
        actor: "conn-2",
        toolName: "file.write",
        category: "file",
        workingDirectory: dir,
        status: "COMPLETED",
        policyLevel: "CONDITIONAL",
        approvalStatus: "not_required",
        exitCode: 0,
        durationMs: 2,
        errorSummary: null,
        createdAt: now,
        updatedAt: now,
      });
      expect(repo1.findById("task-after-unlock")?.status).toBe("COMPLETED");
    } finally {
      db2.close();
      db1.close();
    }
  });
});
