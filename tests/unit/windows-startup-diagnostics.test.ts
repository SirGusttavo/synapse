import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SynapseEventBus } from "../../src/kernel/events.js";
import {
  AutonomyGovernance,
  DAEMON_LEASE_KEY,
  PersistentScheduler,
  ProcessLeaseManager,
  ResourceManager,
} from "../../src/modules/autonomy/index.js";
import { ProjectRegistry } from "../../src/modules/project-registry/index.js";
import { GoalManager } from "../../src/modules/system-diagnostics/index.js";
import {
  runControlledBootRecovery,
  type SchtasksResult,
  WindowsStartupManager,
} from "../../src/modules/windows-integration/index.js";
import { WorkRecoveryService } from "../../src/modules/work-engine/index.js";
import {
  SqliteComputerUseRepository,
  SqliteIntelligenceRepository,
  SqliteLeaseRepository,
  SqliteProjectRepository,
  SqliteResourceRepository,
  SqliteSchedulerRepository,
  SqliteWorkRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("Frente E — Windows Startup Integration, Boot Recovery & Goal Manager", () => {
  it("installs idempotently, verifies status, rejects invalid paths/permissions, uninstalls cleanly, and runs controlled boot recovery", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-win-startup-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const fakeCli = path.join(tmpDir, "main.js");
    fs.writeFileSync(fakeCli, "// cli entry\n");

    const db = new SynapseDatabase(":memory:");
    cleanups.push(() => db.close());

    const cuRepo = new SqliteComputerUseRepository(db.db);
    const createdTasks = new Map<string, string>();
    let simulateDenied = false;

    const fakeSchtasks = (args: string[]): SchtasksResult => {
      if (simulateDenied) {
        return { exitCode: 1, stdout: "", stderr: "ERROR: Access is denied." };
      }
      const cmd = args[0];
      const tnIdx = args.indexOf("/TN");
      const tn = tnIdx >= 0 ? (args[tnIdx + 1] ?? "") : "";
      if (cmd === "/Create") {
        const trIdx = args.indexOf("/TR");
        const tr = trIdx >= 0 ? (args[trIdx + 1] ?? "") : "";
        createdTasks.set(tn, tr);
        return { exitCode: 0, stdout: `SUCCESS: Scheduled task "${tn}" created.`, stderr: "" };
      }
      if (cmd === "/Query") {
        if (!createdTasks.has(tn)) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "ERROR: The system cannot find the file specified.",
          };
        }
        return {
          exitCode: 0,
          stdout: `TaskName: \\${tn}\nStatus: Ready\nLast Run Time: 2026-12-03 08:00:00\nLast Result: 0\nNext Run Time: At logon time\n`,
          stderr: "",
        };
      }
      if (cmd === "/Delete") {
        createdTasks.delete(tn);
        return { exitCode: 0, stdout: "SUCCESS: Deleted.", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "Unknown command" };
    };

    const mgr = new WindowsStartupManager({
      repository: cuRepo,
      workspacePath: tmpDir,
      cliPath: fakeCli,
      platform: "win32",
      schtasksRunner: fakeSchtasks,
    });

    // 1. Not installed initially (never silent!)
    expect(mgr.getStatus().installed).toBe(false);

    // 2. Reject invalid relative path and unsafe task name
    expect(() => mgr.installStartup({ cliPath: "relative/main.js" })).toThrow(/absolute path/i);
    expect(() => mgr.installStartup({ taskName: "bad;name&rm" })).toThrow(
      /Invalid Windows scheduled task name/i,
    );

    // 3. Explicit install (DAEMON_AND_UI) & idempotent re-install
    const st1 = mgr.installStartup({ mode: "DAEMON_AND_UI" });
    expect(st1.installed).toBe(true);
    expect(st1.enabled).toBe(true);
    expect(st1.mode).toBe("DAEMON_AND_UI");
    expect(createdTasks.get(st1.taskName)).toContain("--with-ui");
    expect(createdTasks.get(st1.taskName)).toContain("--boot-recovery");

    const st2 = mgr.installStartup({ mode: "DAEMON_ONLY" });
    expect(st2.installed).toBe(true);
    expect(st2.mode).toBe("DAEMON_ONLY");
    expect(createdTasks.get(st2.taskName)).not.toContain("--with-ui");

    // 4. Permission error recorded cleanly
    simulateDenied = true;
    expect(() => mgr.installStartup()).toThrow(/Access is denied/i);
    expect(cuRepo.getStartupConfig()?.lastError).toMatch(/Access is denied/i);
    simulateDenied = false;

    // 5. Safe idempotent uninstall
    const afterDel = mgr.uninstallStartup();
    expect(afterDel.installed).toBe(false);
    expect(mgr.uninstallStartup().installed).toBe(false);

    // 6. Non-Windows platform gracefully reports unsupported
    const linuxMgr = new WindowsStartupManager({
      repository: cuRepo,
      workspacePath: tmpDir,
      platform: "linux",
    });
    expect(linuxMgr.getStatus().supported).toBe(false);
    expect(() => linuxMgr.installStartup()).toThrow(/only supported on win32/i);

    // 7. Controlled Boot Recovery: single-instance check + missed-run approval safety
    const leaseManager = new ProcessLeaseManager(new SqliteLeaseRepository(db.db));
    const projectRegistry = new ProjectRegistry({ repository: new SqliteProjectRepository(db.db) });
    const proj = projectRegistry.registerProject({ name: "BootProj", rootPath: tmpDir });
    const workRepo = new SqliteWorkRepository(db.db);
    const recovery = new WorkRecoveryService({ workRepository: workRepo });
    const scheduler = new PersistentScheduler({
      repository: new SqliteSchedulerRepository(db.db),
      leaseManager,
      resourceManager: new ResourceManager(new SqliteResourceRepository(db.db)),
      autonomyGovernance: new AutonomyGovernance(),
      dispatcher: async () => ({ summary: "ok" }),
      eventBus: new SynapseEventBus(),
    });

    // Schedule with REQUIRE_APPROVAL missed-run policy -> must NOT auto-run on boot!
    const sched = scheduler.createSchedule({
      name: "Approval-gated weekly job",
      objective: "Run maintenance",
      jobKind: "WORK_PLAN",
      scheduleKind: "INTERVAL",
      projectId: proj.id,
      intervalMinutes: 60,
      missedRunPolicy: "REQUIRE_APPROVAL",
      autonomyMode: "PREPARE",
    });
    // Force overdue nextRunAt in DB (> 2 intervals ago to trigger missed-run)
    db.db
      .prepare("UPDATE schedules SET next_run_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 3 * 3_600_000).toISOString(), sched.id);

    // First: simulate another instance holding daemon lease
    const existingLease = leaseManager.tryAcquire(DAEMON_LEASE_KEY, {
      ownerId: "other-daemon-owner",
      ttlMs: 60_000,
    });
    expect(existingLease.acquired).toBe(true);
    const bootWhileRunning = await runControlledBootRecovery(
      { leaseManager, workRecoveryService: recovery, scheduler, startupManager: mgr },
      "boot-owner-2",
    );
    expect(bootWhileRunning.alreadyRunning).toBe(true);
    expect(bootWhileRunning.schedulesEvaluated).toBe(0);

    // Release other lease -> boot recovery runs, respects REQUIRE_APPROVAL
    existingLease.handle?.release();
    const bootReport = await runControlledBootRecovery(
      { leaseManager, workRecoveryService: recovery, scheduler, startupManager: mgr },
      "boot-owner-2",
    );
    expect(bootReport.alreadyRunning).toBe(false);
    expect(bootReport.schedulesAwaitingApproval).toBe(1);
    expect(bootReport.schedulesDispatched).toBe(0);

    // 8. Goal Manager evidence-based milestones
    const goalMgr = new GoalManager(new SqliteIntelligenceRepository(db.db));
    const goal = goalMgr.createGoal({
      title: "Dominar Arquitetura Back-end e IA Local",
      description: "Aprofundar SQLite FTS5, embeddings locais e automação governada",
      category: "LEARNING",
      priority: "HIGH",
      projectIds: [proj.id],
      milestones: ["Configurar radar de pesquisa", "Concluir trilha FTS5"],
    });
    expect(goal.progressPercent).toBe(0);
    const m1 = goal.milestones[0];
    expect(m1).toBeTruthy();
    if (m1) {
      const updated = goalMgr.completeMilestone(goal.id, m1.id, "45 itens indexados");
      expect(updated.progressPercent).toBe(50);
    }

    // 9. Real Windows schtasks per-user roundtrip test (isolated unique task name, always cleaned up!)
    if (process.platform === "win32") {
      const realTaskName = `SYNAPSE_Test_${crypto.randomBytes(4).toString("hex")}`;
      const realMgr = new WindowsStartupManager({
        repository: cuRepo,
        workspacePath: tmpDir,
        cliPath: fakeCli,
        taskName: realTaskName,
      });
      try {
        const installed = realMgr.installStartup({ mode: "DAEMON_ONLY", taskName: realTaskName });
        expect(installed.installed).toBe(true);
        expect(realMgr.getStatus(realTaskName).installed).toBe(true);
      } finally {
        realMgr.uninstallStartup(realTaskName);
      }
      expect(realMgr.getStatus(realTaskName).installed).toBe(false);
    }
  });
});
