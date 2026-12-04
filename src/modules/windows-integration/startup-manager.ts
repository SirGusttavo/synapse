import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SystemIntegrationError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  BootRecoveryReport,
  WindowsStartupConfig,
  WindowsStartupMode,
  WindowsStartupStatus,
} from "../../kernel/stage5-types.js";
import type { SqliteComputerUseRepository } from "../../storage/index.js";
import {
  DAEMON_LEASE_KEY,
  type PersistentScheduler,
  type ProcessLeaseManager,
} from "../autonomy/index.js";
import type { WorkRecoveryService } from "../work-engine/index.js";

export const DEFAULT_STARTUP_TASK_NAME = "SYNAPSE_User_Daemon";
const HKCU_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const TASK_NAME_REGEX = /^[A-Za-z0-9_-]{3,64}$/;
const UNSAFE_PATH_CHARS = /[;&|`$<>^!\r\n]/;

export interface SchtasksResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SchtasksRunner = (args: string[]) => SchtasksResult;

function defaultSchtasksRunner(args: string[]): SchtasksResult {
  const res = spawnSync("schtasks.exe", args, {
    shell: false,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

function defaultRegRunner(args: string[]): SchtasksResult {
  const res = spawnSync("reg.exe", args, {
    shell: false,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

function isAccessDeniedOutput(text: string): boolean {
  return /access is denied|acesso negado/i.test(text);
}

function validateSafeAbsolutePath(label: string, targetPath: string, mustExist = true): string {
  if (!targetPath || !path.isAbsolute(targetPath)) {
    throw new ValidationError(`${label} must be an absolute path`, { details: { targetPath } });
  }
  if (UNSAFE_PATH_CHARS.test(targetPath)) {
    throw new ValidationError(`${label} contains unsafe shell characters`, {
      details: { targetPath },
    });
  }
  const normalized = path.resolve(targetPath);
  if (mustExist && !fs.existsSync(normalized)) {
    throw new ValidationError(`${label} does not exist: '${normalized}'`, {
      details: { targetPath: normalized },
    });
  }
  return normalized;
}

function parseSchtasksListOutput(stdout: string): {
  lastRunTime: string | null;
  lastResult: string | null;
  nextRunTime: string | null;
  status: string | null;
} {
  const lines = stdout.split(/\r?\n/);
  const extract = (keys: string[]): string | null => {
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (keys.some((k) => key.includes(k)) && val.length > 0 && val.toUpperCase() !== "N/A") {
        return val;
      }
    }
    return null;
  };
  return {
    lastRunTime: extract(["last run time", "última hora de execução", "ultima hora"]),
    lastResult: extract(["last result", "último resultado", "ultimo resultado"]),
    nextRunTime: extract(["next run time", "próxima hora de execução", "proxima hora"]),
    status: extract(["status"]),
  };
}

export interface WindowsStartupManagerOptions {
  repository: SqliteComputerUseRepository;
  workspacePath: string;
  taskName?: string;
  nodePath?: string;
  cliPath?: string;
  platform?: NodeJS.Platform;
  schtasksRunner?: SchtasksRunner;
  regRunner?: SchtasksRunner;
  eventBus?: SynapseEventBus;
}

export interface InstallStartupOptions {
  mode?: WindowsStartupMode;
  taskName?: string;
  nodePath?: string;
  cliPath?: string;
  workspacePath?: string;
}

/**
 * Per-user Windows Task Scheduler integration (`schtasks.exe`, `/SC ONLOGON /RL LIMITED`).
 * Never elevates to SYSTEM/Administrator, never registers silently, validates all absolute paths,
 * supports idempotent installation, safe removal, and live status verification.
 */
export class WindowsStartupManager {
  private readonly platform: NodeJS.Platform;
  private readonly runSchtasks: SchtasksRunner;
  private readonly runReg: SchtasksRunner | null;
  private readonly defaultTaskName: string;

  constructor(private readonly options: WindowsStartupManagerOptions) {
    this.platform = options.platform ?? process.platform;
    this.runSchtasks = options.schtasksRunner ?? defaultSchtasksRunner;
    // When custom schtasksRunner is injected without regRunner, keep pure schtasks test semantics
    this.runReg = options.regRunner ?? (options.schtasksRunner ? null : defaultRegRunner);
    this.defaultTaskName = options.taskName ?? DEFAULT_STARTUP_TASK_NAME;
  }

  private assertTaskName(name: string): string {
    if (!TASK_NAME_REGEX.test(name)) {
      throw new ValidationError(
        `Invalid Windows scheduled task name '${name}' (must match ${TASK_NAME_REGEX.source})`,
      );
    }
    return name;
  }

  private isSchtasksAvailable(): boolean {
    if (this.platform !== "win32") return false;
    if (this.options.schtasksRunner) return true;
    const check = spawnSync("where.exe", ["schtasks.exe"], {
      shell: false,
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    });
    return check.status === 0;
  }

  public getStatus(taskNameOverride?: string): WindowsStartupStatus {
    const saved = this.options.repository.getStartupConfig();
    const taskName = this.assertTaskName(
      taskNameOverride ?? saved?.taskName ?? this.defaultTaskName,
    );
    const supported = this.platform === "win32";
    const schtasksAvailable = this.isSchtasksAvailable();
    const errors: string[] = [];

    if (!supported) {
      return {
        platform: this.platform,
        supported: false,
        schtasksAvailable: false,
        installed: false,
        enabled: false,
        mode: saved?.mode ?? "DAEMON_ONLY",
        taskName,
        lastRunTime: null,
        lastResult: null,
        nextRunTime: null,
        config: saved,
        errors: [`Windows Task Scheduler startup is not supported on platform '${this.platform}'.`],
      };
    }

    if (!schtasksAvailable) {
      return {
        platform: this.platform,
        supported: true,
        schtasksAvailable: false,
        installed: false,
        enabled: false,
        mode: saved?.mode ?? "DAEMON_ONLY",
        taskName,
        lastRunTime: null,
        lastResult: null,
        nextRunTime: null,
        config: saved,
        errors: ["schtasks.exe not found on this Windows host."],
      };
    }

    const query = this.runSchtasks(["/Query", "/TN", taskName, "/FO", "LIST", "/V"]);
    const schtasksInstalled = query.exitCode === 0;
    const hkcuInstalled =
      !schtasksInstalled && this.runReg !== null
        ? this.runReg(["query", HKCU_RUN_KEY, "/v", taskName]).exitCode === 0
        : false;
    const installed = schtasksInstalled || hkcuInstalled;
    const parsed = schtasksInstalled
      ? parseSchtasksListOutput(query.stdout)
      : {
          lastRunTime: saved?.lastBootAt ?? null,
          lastResult: hkcuInstalled ? "HKCU_LOGON_REGISTERED" : null,
          nextRunTime: hkcuInstalled ? "At user logon (HKCU\\Run)" : null,
          status: hkcuInstalled ? "Ready" : null,
        };

    if (!installed && saved?.enabled) {
      errors.push(
        `Startup config is enabled in SQLite, but Windows task '${taskName}' was not found in Task Scheduler.`,
      );
    }
    if (saved?.lastError) {
      errors.push(saved.lastError);
    }

    return {
      platform: this.platform,
      supported: true,
      schtasksAvailable: true,
      installed,
      enabled: installed && (saved?.enabled ?? true),
      mode: saved?.mode ?? "DAEMON_ONLY",
      taskName,
      lastRunTime: parsed.lastRunTime,
      lastResult: parsed.lastResult,
      nextRunTime: parsed.nextRunTime,
      config: saved,
      errors,
    };
  }

  /**
   * Explicitly installs or updates (idempotently) a per-user Windows logon task with
   * limited privileges (`/RL LIMITED`) and verified absolute paths.
   */
  public installStartup(opts?: InstallStartupOptions): WindowsStartupStatus {
    if (this.platform !== "win32") {
      throw new SystemIntegrationError(
        `Windows startup installation is only supported on win32 (current: ${this.platform})`,
      );
    }

    const taskName = this.assertTaskName(opts?.taskName ?? this.defaultTaskName);
    const mode: WindowsStartupMode = opts?.mode ?? "DAEMON_ONLY";
    const nodePath = validateSafeAbsolutePath(
      "nodePath",
      opts?.nodePath ?? this.options.nodePath ?? process.execPath,
      true,
    );
    const cliPath = validateSafeAbsolutePath(
      "cliPath",
      opts?.cliPath ??
        this.options.cliPath ??
        path.resolve(this.options.workspacePath, "dist", "cli", "main.js"),
      true,
    );
    const workspacePath = validateSafeAbsolutePath(
      "workspacePath",
      opts?.workspacePath ?? this.options.workspacePath,
      true,
    );

    const uiFlag = mode === "DAEMON_AND_UI" ? " --with-ui" : "";
    const taskRunCmd = `"${nodePath}" "${cliPath}" daemon run --boot-recovery --workspace "${workspacePath}"${uiFlag}`;

    // Per-user, least privilege (/RL LIMITED), idempotent (/F)
    const createRes = this.runSchtasks([
      "/Create",
      "/F",
      "/SC",
      "ONLOGON",
      "/RL",
      "LIMITED",
      "/TN",
      taskName,
      "/TR",
      taskRunCmd,
    ]);

    const now = new Date().toISOString();
    const existing = this.options.repository.getStartupConfig();
    if (createRes.exitCode !== 0) {
      const errMsg = (createRes.stderr || createRes.stdout || "schtasks /Create failed").trim();
      // On unprivileged Windows 11 sessions, schtasks /SC ONLOGON requires elevation;
      // fall back cleanly to least-privilege per-user HKCU\...\Run when available.
      let fallbackOk = false;
      if (isAccessDeniedOutput(errMsg) && this.runReg !== null) {
        const regRes = this.runReg([
          "add",
          HKCU_RUN_KEY,
          "/v",
          taskName,
          "/t",
          "REG_SZ",
          "/d",
          taskRunCmd,
          "/f",
        ]);
        fallbackOk = regRes.exitCode === 0;
      }

      if (!fallbackOk) {
        const failedCfg: WindowsStartupConfig = {
          taskName,
          enabled: false,
          mode,
          nodePath,
          cliPath,
          workspacePath,
          lastBootAt: existing?.lastBootAt ?? null,
          lastError: errMsg,
          installedAt: existing?.installedAt ?? null,
          updatedAt: now,
        };
        this.options.repository.saveStartupConfig(failedCfg);
        throw new SystemIntegrationError(
          `Failed to register Windows startup task '${taskName}': ${errMsg}`,
        );
      }
    }

    const savedCfg: WindowsStartupConfig = {
      taskName,
      enabled: true,
      mode,
      nodePath,
      cliPath,
      workspacePath,
      lastBootAt: existing?.lastBootAt ?? null,
      lastError: null,
      installedAt: existing?.installedAt ?? now,
      updatedAt: now,
    };
    this.options.repository.saveStartupConfig(savedCfg);
    const status = this.getStatus(taskName);
    this.options.eventBus?.emit("startup:updated", status);
    return status;
  }

  /**
   * Safely and idempotently removes the per-user Windows logon task.
   */
  public uninstallStartup(taskNameOverride?: string): WindowsStartupStatus {
    const existing = this.options.repository.getStartupConfig();
    const taskName = this.assertTaskName(
      taskNameOverride ?? existing?.taskName ?? this.defaultTaskName,
    );

    if (this.platform === "win32" && this.isSchtasksAvailable()) {
      const query = this.runSchtasks(["/Query", "/TN", taskName]);
      if (query.exitCode === 0) {
        const del = this.runSchtasks(["/Delete", "/F", "/TN", taskName]);
        if (del.exitCode !== 0) {
          const errMsg = (del.stderr || del.stdout || "schtasks /Delete failed").trim();
          throw new SystemIntegrationError(
            `Failed to uninstall Windows startup task '${taskName}': ${errMsg}`,
          );
        }
      }
      if (this.runReg !== null) {
        const regQuery = this.runReg(["query", HKCU_RUN_KEY, "/v", taskName]);
        if (regQuery.exitCode === 0) {
          this.runReg(["delete", HKCU_RUN_KEY, "/v", taskName, "/f"]);
        }
      }
    }

    if (existing) {
      this.options.repository.saveStartupConfig({
        ...existing,
        enabled: false,
        lastError: null,
        updatedAt: new Date().toISOString(),
      });
    }

    const status = this.getStatus(taskName);
    this.options.eventBus?.emit("startup:updated", status);
    return status;
  }

  public recordBootEvent(error?: string | null): void {
    const existing = this.options.repository.getStartupConfig();
    if (!existing) return;
    this.options.repository.saveStartupConfig({
      ...existing,
      lastBootAt: new Date().toISOString(),
      lastError: error ?? null,
      updatedAt: new Date().toISOString(),
    });
  }
}

export interface BootRecoveryDependencies {
  leaseManager: ProcessLeaseManager;
  workRecoveryService: WorkRecoveryService;
  scheduler: PersistentScheduler;
  startupManager?: WindowsStartupManager;
}

/**
 * Controlled boot-recovery sequence executed when the daemon starts after OS logon/reboot:
 * 1. Single-instance lease check (no duplicate daemon)
 * 2. WorkRecoveryService reconciliation (never replays side-effect tasks blindly)
 * 3. Scheduler missed-run policy evaluation (never runs approval-required tasks automatically)
 */
export async function runControlledBootRecovery(
  deps: BootRecoveryDependencies,
  ownerId: string,
): Promise<BootRecoveryReport> {
  const recoveredAt = new Date().toISOString();
  const warnings: string[] = [];

  const activeDaemonLease = deps.leaseManager.getLease(DAEMON_LEASE_KEY);
  const leaseNotExpired =
    activeDaemonLease !== null && Date.parse(activeDaemonLease.expiresAt) > Date.now();
  if (activeDaemonLease && leaseNotExpired && activeDaemonLease.ownerId !== ownerId) {
    warnings.push(
      `Another SYNAPSE daemon instance (${activeDaemonLease.ownerId}, pid=${activeDaemonLease.pid}) already holds an active lease.`,
    );
    return {
      recoveredAt,
      alreadyRunning: true,
      worksRecovered: 0,
      worksAwaitingReconciliation: 0,
      schedulesEvaluated: 0,
      schedulesDispatched: 0,
      schedulesAwaitingApproval: 0,
      schedulesSkipped: 0,
      warnings,
    };
  }

  const recoveryResults = deps.workRecoveryService.recoverAllActiveWorks("boot-recovery");
  const worksRecovered = recoveryResults.length;
  const worksAwaitingReconciliation = recoveryResults.filter(
    (r) => r.requiresHumanIntervention,
  ).length;

  const runs = await deps.scheduler.tick();
  const schedulesDispatched = runs.filter(
    (r) => r.status === "COMPLETED" || r.status === "RUNNING",
  ).length;
  const schedulesAwaitingApproval = runs.filter((r) => r.status === "WAITING_APPROVAL").length;
  const schedulesSkipped = runs.filter((r) => r.status === "SKIPPED").length;

  deps.startupManager?.recordBootEvent(null);

  return {
    recoveredAt,
    alreadyRunning: false,
    worksRecovered,
    worksAwaitingReconciliation,
    schedulesEvaluated: runs.length,
    schedulesDispatched,
    schedulesAwaitingApproval,
    schedulesSkipped,
    warnings,
  };
}
