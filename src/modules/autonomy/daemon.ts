import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DaemonError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  AutonomyMode,
  DaemonStateRecord,
  ScheduleRunRecord,
} from "../../kernel/stage4-types.js";
import type { SqliteLeaseRepository } from "../../storage/index.js";
import type { AuditService } from "../audit/index.js";
import { redactText } from "../security/index.js";
import { isPidAlive, type LeaseHandle, type ProcessLeaseManager } from "./lease-manager.js";
import type { PersistentScheduler } from "./scheduler.js";

export const DAEMON_LEASE_KEY = "synapse:daemon";

export interface SynapseDaemonOptions {
  workspaceDir: string;
  leaseManager: ProcessLeaseManager;
  leaseRepository: SqliteLeaseRepository;
  scheduler: PersistentScheduler;
  auditService?: AuditService;
  eventBus?: SynapseEventBus;
  recoverInterruptedWorks?: () => Promise<number>;
  tickIntervalMs?: number;
  leaseTtlMs?: number;
  autonomyMode?: AutonomyMode;
}

/**
 * Single-instance background daemon keeping SYNAPSE alive, recovering interrupted works,
 * renewing cross-process leases, and ticking the PersistentScheduler reliably.
 */
export class SynapseDaemon {
  private readonly tickIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly logPath: string;
  private lease: LeaseHandle | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private state: DaemonStateRecord;

  constructor(private readonly options: SynapseDaemonOptions) {
    this.tickIntervalMs = Math.max(250, options.tickIntervalMs ?? 5_000);
    this.leaseTtlMs = Math.max(5_000, options.leaseTtlMs ?? 30_000);
    this.logPath = path.join(options.workspaceDir, ".synapse", "daemon.log");
    this.state = options.leaseRepository.getDaemonState("default") ?? {
      id: "default",
      pid: null,
      state: "STOPPED",
      startedAt: null,
      lastHeartbeatAt: null,
      stoppedAt: null,
      autonomyMode: options.autonomyMode ?? "OBSERVE",
      activeRuns: 0,
      lastError: null,
      metadata: {},
    };
  }

  public getLogPath(): string {
    return this.logPath;
  }

  public getStatus(): DaemonStateRecord & { leaseActive: boolean; pidAlive: boolean } {
    const stored = this.options.leaseRepository.getDaemonState("default") ?? this.state;
    const lease = this.options.leaseManager.getLease(DAEMON_LEASE_KEY);
    const nowIso = new Date().toISOString();
    const leaseActive = Boolean(lease && lease.expiresAt > nowIso);
    const pidAlive = stored.pid ? isPidAlive(stored.pid) : false;

    // Reflect truth if a previous daemon crashed without clean shutdown
    if ((stored.state === "RUNNING" || stored.state === "PAUSED") && (!leaseActive || !pidAlive)) {
      return {
        ...stored,
        state: "STOPPED",
        leaseActive,
        pidAlive,
      };
    }

    return {
      ...stored,
      leaseActive,
      pidAlive,
    };
  }

  private appendLog(level: "INFO" | "WARN" | "ERROR", message: string): void {
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      const line = `[${new Date().toISOString()}] [${level}] [pid=${process.pid}] ${redactText(message)}\n`;
      fs.appendFileSync(this.logPath, line, "utf8");
    } catch {
      // Non-fatal if log file cannot be appended
    }
  }

  private persistState(patch: Partial<DaemonStateRecord>): DaemonStateRecord {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.options.leaseRepository.saveDaemonState(this.state);
    this.options.eventBus?.emit("daemon:updated", this.state);
    return this.state;
  }

  public async start(): Promise<DaemonStateRecord> {
    if (this.lease) {
      return this.state;
    }

    const acquired = this.options.leaseManager.tryAcquire(DAEMON_LEASE_KEY, {
      ttlMs: this.leaseTtlMs,
      metadata: { workspaceDir: this.options.workspaceDir },
    });

    if (!acquired.acquired || !acquired.handle) {
      throw new DaemonError(
        `Another SYNAPSE daemon instance is already active (pid=${acquired.currentHolder.pid}, host=${acquired.currentHolder.hostname}, expiresAt=${acquired.currentHolder.expiresAt})`,
        { details: { holder: acquired.currentHolder } },
      );
    }

    this.lease = acquired.handle;
    const nowIso = new Date().toISOString();
    this.persistState({
      pid: process.pid,
      state: "STARTING",
      startedAt: nowIso,
      lastHeartbeatAt: nowIso,
      stoppedAt: null,
      autonomyMode: this.options.autonomyMode ?? this.state.autonomyMode,
      activeRuns: 0,
      lastError: null,
      metadata: {
        workspaceDir: this.options.workspaceDir,
        leaseOwner: this.lease.ownerId,
      },
    });
    this.appendLog("INFO", `Daemon starting (autonomyMode=${this.state.autonomyMode})`);

    // Recover interrupted works before dispatching new scheduled runs
    if (this.options.recoverInterruptedWorks) {
      try {
        const recovered = await this.options.recoverInterruptedWorks();
        if (recovered > 0) {
          this.appendLog("INFO", `Recovered ${recovered} interrupted work item(s) on startup`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendLog("WARN", `Interrupted work recovery warning: ${msg}`);
      }
    }

    this.persistState({ state: "RUNNING", lastHeartbeatAt: new Date().toISOString() });
    this.appendLog("INFO", "Daemon is RUNNING");

    this.timer = setInterval(() => {
      void this.tickOnce();
    }, this.tickIntervalMs);
    this.timer.unref?.();

    return this.state;
  }

  public async tickOnce(now: Date = new Date()): Promise<ScheduleRunRecord[]> {
    if (!this.lease || this.ticking) {
      return [];
    }
    this.ticking = true;
    try {
      const renewed = this.lease.renew(this.leaseTtlMs);
      if (!renewed) {
        const msg = "Lost daemon single-instance lease; stopping cleanly";
        this.appendLog("ERROR", msg);
        this.persistState({ state: "ERROR", lastError: msg });
        // Release ticking flag BEFORE calling stop() to prevent a 5s self-deadlock
        this.ticking = false;
        await this.stop({ fromTick: true });
        return [];
      }

      const stored = this.options.leaseRepository.getDaemonState("default");
      if (stored?.state === "PAUSED" || this.state.state === "PAUSED") {
        this.persistState({ state: "PAUSED", lastHeartbeatAt: now.toISOString() });
        return [];
      }

      this.persistState({
        state: "RUNNING",
        lastHeartbeatAt: now.toISOString(),
        activeRuns: 1,
      });

      const runs = await this.options.scheduler.tick(now);
      for (const run of runs) {
        this.appendLog(
          run.status === "FAILED" ? "ERROR" : "INFO",
          `Schedule ${run.scheduleId.slice(0, 8)} run ${run.id.slice(0, 8)} -> ${run.status}${run.summary ? `: ${run.summary}` : ""}${run.error ? ` (${run.error})` : ""}`,
        );
      }

      this.persistState({
        activeRuns: 0,
        lastHeartbeatAt: new Date().toISOString(),
      });
      return runs;
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err));
      this.appendLog("ERROR", `Tick error: ${msg}`);
      this.persistState({
        activeRuns: 0,
        lastError: msg,
        lastHeartbeatAt: new Date().toISOString(),
      });
      return [];
    } finally {
      this.ticking = false;
    }
  }

  private recordDaemonAudit(
    operation: string,
    input: Record<string, unknown>,
    status: "COMPLETED" | "FAILED" = "COMPLETED",
  ): void {
    this.options.auditService?.record({
      taskId: `daemon-${Date.now()}`,
      actor: "synapse-daemon",
      operation,
      category: "system",
      workingDirectory: this.options.workspaceDir,
      input,
      policyLevel: "AUTO",
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      durationMs: 0,
      status,
      exitCode: status === "COMPLETED" ? 0 : 1,
      errorSummary: null,
    });
  }

  public pause(): DaemonStateRecord {
    this.appendLog("INFO", "Daemon paused by operator");
    this.recordDaemonAudit("daemon.pause", {});
    return this.persistState({ state: "PAUSED", lastHeartbeatAt: new Date().toISOString() });
  }

  public resume(): DaemonStateRecord {
    this.appendLog("INFO", "Daemon resumed by operator");
    this.recordDaemonAudit("daemon.resume", {});
    return this.persistState({ state: "RUNNING", lastHeartbeatAt: new Date().toISOString() });
  }

  public setAutonomyMode(mode: AutonomyMode): DaemonStateRecord {
    this.appendLog("INFO", `Daemon autonomy mode changed to ${mode}`);
    this.recordDaemonAudit("daemon.set_autonomy_mode", { mode });
    return this.persistState({ autonomyMode: mode, lastHeartbeatAt: new Date().toISOString() });
  }

  public async stop(opts?: { fromTick?: boolean }): Promise<DaemonStateRecord> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    // Wait briefly if an external tick is finishing (never self-wait when called from tickOnce)
    if (!opts?.fromTick) {
      const waitStart = Date.now();
      while (this.ticking && Date.now() - waitStart < 5_000) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    const ownedLease = this.lease !== null;
    if (this.lease) {
      this.lease.release();
      this.lease = null;
    }

    // Never clobber another live daemon instance's persisted state if we didn't hold the lease
    if (!ownedLease) {
      return this.getStatus();
    }

    const nowIso = new Date().toISOString();
    this.appendLog("INFO", "Daemon stopped cleanly");
    this.recordDaemonAudit("daemon.stop", { fromTick: Boolean(opts?.fromTick) });
    return this.persistState({
      pid: null,
      state: "STOPPED",
      activeRuns: 0,
      stoppedAt: nowIso,
      lastHeartbeatAt: nowIso,
    });
  }

  public readLogs(lines = 80): string[] {
    if (!fs.existsSync(this.logPath)) return [];
    const content = fs.readFileSync(this.logPath, "utf8");
    const all = content.split(/\r?\n/).filter(Boolean);
    return all.slice(-Math.max(1, Math.min(500, lines)));
  }
}

/**
 * Helper for CLI `synapse daemon start|stop|status|logs` managing a detached background
 * `synapse daemon run` process without silently installing OS services.
 */
export const DaemonProcessController = {
  startDetached(options: {
    cliEntryPath: string;
    workspaceDir: string;
    configPath?: string;
    autonomyMode?: AutonomyMode;
  }): { pid: number } {
    const args = [options.cliEntryPath, "daemon", "run", "--workspace", options.workspaceDir];
    if (options.configPath) {
      args.push("--config", options.configPath);
    }
    if (options.autonomyMode) {
      args.push("--mode", options.autonomyMode);
    }
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    if (!child.pid) {
      throw new DaemonError("Failed to spawn detached SYNAPSE daemon process");
    }
    return { pid: child.pid };
  },

  stopPid(pid: number): boolean {
    if (!isPidAlive(pid)) return false;
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Returns an explicit opt-in PowerShell Scheduled Task command for Windows Startup.
   * Never executes automatically without operator consent.
   */
  buildOptInWindowsStartupCommand(cliEntryPath: string, workspaceDir: string): string {
    return `schtasks /Create /TN "SYNAPSE-Daemon" /SC ONLOGON /RL LIMITED /TR "\\"${process.execPath}\\" \\"${cliEntryPath}\\" daemon run --workspace \\"${workspaceDir}\\""`;
  },
};
