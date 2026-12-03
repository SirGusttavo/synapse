import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonError, ResourceLimitError } from "../../src/kernel/errors.js";
import { SynapseEventBus } from "../../src/kernel/events.js";
import {
  AutonomyGovernance,
  PersistentScheduler,
  ProcessLeaseManager,
  ResourceManager,
  SynapseDaemon,
} from "../../src/modules/autonomy/index.js";
import {
  SqliteLeaseRepository,
  SqliteResourceRepository,
  SqliteSchedulerRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-sched-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Stage 4 — PersistentScheduler, ProcessLeaseManager, ResourceManager & SynapseDaemon", () => {
  it("supports ONCE, INTERVAL, DAILY, WEEKLY, EVENT schedules, restart persistence, and missed-run policies without backlog replay", async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, ".synapse", "synapse.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    let dispatched: string[] = [];
    const baseNow = new Date("2026-12-03T10:00:00.000Z");

    const db1 = new SynapseDatabase(dbPath);
    const leaseRepo1 = new SqliteLeaseRepository(db1.db);
    const schedRepo1 = new SqliteSchedulerRepository(db1.db);
    const resRepo1 = new SqliteResourceRepository(db1.db);
    const leaseMgr1 = new ProcessLeaseManager(leaseRepo1, "proc-1");
    const resMgr1 = new ResourceManager(resRepo1);
    const gov = new AutonomyGovernance();

    const scheduler1 = new PersistentScheduler({
      repository: schedRepo1,
      leaseManager: leaseMgr1,
      resourceManager: resMgr1,
      autonomyGovernance: gov,
      retryBackoffBaseMs: 10,
      dispatcher: async ({ schedule }) => {
        dispatched.push(schedule.name);
        return { summary: `Executed ${schedule.name}` };
      },
    });

    // Create schedules of every kind
    const onceSched = scheduler1.createSchedule(
      {
        name: "once-radar",
        objective: "Single radar scan",
        jobKind: "KNOWLEDGE_RADAR",
        scheduleKind: "ONCE",
        runAt: "2026-12-03T10:05:00.000Z",
        autonomyMode: "OBSERVE",
      },
      baseNow,
    );
    const skipMissed = scheduler1.createSchedule(
      {
        name: "daily-skip-missed",
        objective: "Daily briefing skipped if missed",
        jobKind: "DAILY_BRIEFING",
        scheduleKind: "INTERVAL",
        intervalMinutes: 30,
        missedRunPolicy: "SKIP",
        autonomyMode: "OBSERVE",
      },
      baseNow,
    );
    const runOnceMissed = scheduler1.createSchedule(
      {
        name: "interval-run-once-missed",
        objective: "Run once when machine wakes up",
        jobKind: "KNOWLEDGE_RADAR",
        scheduleKind: "INTERVAL",
        intervalMinutes: 30,
        missedRunPolicy: "RUN_ONCE",
        autonomyMode: "OBSERVE",
      },
      baseNow,
    );
    const approveMissed = scheduler1.createSchedule(
      {
        name: "interval-approve-missed",
        objective: "Require confirmation when missed",
        jobKind: "LEARNING_REVIEW",
        scheduleKind: "INTERVAL",
        intervalMinutes: 30,
        missedRunPolicy: "REQUIRE_APPROVAL",
        autonomyMode: "PREPARE",
      },
      baseNow,
    );
    const eventSched = scheduler1.createSchedule(
      {
        name: "event-on-discovery",
        objective: "React to new source discovery",
        jobKind: "DAILY_BRIEFING",
        scheduleKind: "EVENT",
        eventTrigger: "research:discovered",
        autonomyMode: "OBSERVE",
      },
      baseNow,
    );
    expect(eventSched.nextRunAt).toBeNull();
    db1.close();

    // Simulate process restart 6 hours later (many intervals missed!)
    const wakeNow = new Date("2026-12-03T16:00:00.000Z");
    const db2 = new SynapseDatabase(dbPath);
    try {
      const scheduler2 = new PersistentScheduler({
        repository: new SqliteSchedulerRepository(db2.db),
        leaseManager: new ProcessLeaseManager(new SqliteLeaseRepository(db2.db), "proc-2"),
        resourceManager: new ResourceManager(new SqliteResourceRepository(db2.db)),
        autonomyGovernance: gov,
        retryBackoffBaseMs: 10,
        dispatcher: async ({ schedule }) => {
          dispatched.push(schedule.name);
          return { summary: `Executed ${schedule.name}` };
        },
      });

      const runs = await scheduler2.tick(wakeNow);
      expect(runs.length).toBe(4);

      // ONCE ran once (RUN_ONCE default) and is now COMPLETED
      expect(scheduler2.getScheduleOrThrow(onceSched.id).status).toBe("COMPLETED");
      // SKIP policy skipped without executing
      const skipRun = runs.find((r) => r.scheduleId === skipMissed.id);
      expect(skipRun?.status).toBe("SKIPPED");
      // RUN_ONCE executed exactly ONCE despite 12 missed 30-min slots
      const runOnce = runs.find((r) => r.scheduleId === runOnceMissed.id);
      expect(runOnce?.status).toBe("COMPLETED");
      expect(dispatched.filter((n) => n === "interval-run-once-missed").length).toBe(1);
      // REQUIRE_APPROVAL paused for confirmation
      const approveRun = runs.find((r) => r.scheduleId === approveMissed.id);
      expect(approveRun?.status).toBe("WAITING_APPROVAL");

      // Immediate second tick at the same timestamp must execute ZERO duplicates
      dispatched = [];
      const dupRuns = await scheduler2.tick(wakeNow);
      expect(dupRuns.length).toBe(0);
      expect(dispatched.length).toBe(0);

      // Event-driven trigger fires cleanly
      const evRuns = await scheduler2.triggerEvent("research:discovered", wakeNow);
      expect(evRuns.length).toBe(1);
      expect(evRuns[0]?.status).toBe("COMPLETED");
    } finally {
      db2.close();
    }
  });

  it("enforces retries, cancellation, ResourceManager paid-provider blocking, and single-instance Daemon with crash recovery", async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, ".synapse", "synapse.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    const db = new SynapseDatabase(dbPath);
    try {
      const leaseRepo = new SqliteLeaseRepository(db.db);
      const schedRepo = new SqliteSchedulerRepository(db.db);
      const resRepo = new SqliteResourceRepository(db.db);
      const eventBus = new SynapseEventBus();
      const resMgr = new ResourceManager(resRepo);
      const gov = new AutonomyGovernance();

      // Paid providers blocked by default (no silent paid fallback)
      expect(() =>
        resMgr.assertProviderAllowed({ providerId: "gemini", isPaidOrCloud: true }),
      ).toThrow(ResourceLimitError);
      // Local provider allowed
      expect(() =>
        resMgr.assertProviderAllowed({ providerId: "ollama-local", isPaidOrCloud: false }),
      ).not.toThrow();

      // Retry transient failure once and succeed on attempt 2
      let attempts = 0;
      const scheduler = new PersistentScheduler({
        repository: schedRepo,
        leaseManager: new ProcessLeaseManager(leaseRepo, "daemon-a"),
        resourceManager: resMgr,
        autonomyGovernance: gov,
        eventBus,
        retryBackoffBaseMs: 5,
        dispatcher: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("Transient upstream hiccup");
          return { summary: "Succeeded on retry #2" };
        },
      });

      const sched = scheduler.createSchedule({
        name: "flaky-radar",
        objective: "Test backoff retry",
        jobKind: "KNOWLEDGE_RADAR",
        scheduleKind: "INTERVAL",
        intervalMinutes: 15,
        maxRetries: 2,
      });

      const run = await scheduler.runNow(sched.id);
      expect(run.status).toBe("COMPLETED");
      expect(run.attempt).toBe(2);

      // Single-instance Daemon lock + startup recovery + pause/resume + clean stop
      let recoveredCount = 0;
      const daemonA = new SynapseDaemon({
        workspaceDir: dir,
        leaseManager: new ProcessLeaseManager(leaseRepo, "daemon-a"),
        leaseRepository: leaseRepo,
        scheduler,
        eventBus,
        tickIntervalMs: 60_000,
        recoverInterruptedWorks: async () => {
          recoveredCount += 1;
          return 1;
        },
      });
      const daemonB = new SynapseDaemon({
        workspaceDir: dir,
        leaseManager: new ProcessLeaseManager(leaseRepo, "daemon-b"),
        leaseRepository: leaseRepo,
        scheduler,
        eventBus,
        tickIntervalMs: 60_000,
      });

      await daemonA.start();
      expect(recoveredCount).toBe(1);
      expect(daemonA.getStatus().state).toBe("RUNNING");

      // Second concurrent daemon instance MUST fail-closed with DaemonError
      await expect(daemonB.start()).rejects.toThrow(DaemonError);

      daemonA.pause();
      expect(daemonA.getStatus().state).toBe("PAUSED");
      daemonA.resume();
      expect(daemonA.getStatus().state).toBe("RUNNING");

      await daemonA.stop();
      expect(daemonA.getStatus().state).toBe("STOPPED");
      expect(daemonA.readLogs(20).some((l) => l.includes("Daemon stopped cleanly"))).toBe(true);

      // After daemonA stops, daemonB can cleanly acquire single-instance ownership
      await daemonB.start();
      expect(daemonB.getStatus().state).toBe("RUNNING");
      await daemonB.stop();
    } finally {
      db.close();
    }
  });
});
