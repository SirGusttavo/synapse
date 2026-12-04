import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import type { AutonomyMode, ScheduleJobKind, ScheduleKind } from "../../kernel/stage4-types.js";
import type { WindowsStartupMode } from "../../kernel/stage5-types.js";
import { DaemonProcessController } from "../../modules/autonomy/index.js";
import { SynapseRuntime } from "../../runtime/runtime.js";

export interface AutonomyCliDeps {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
}

interface BaseOpts {
  workspace?: string;
  config?: string;
  json?: boolean;
}

function createRuntime(opts: BaseOpts): SynapseRuntime {
  return SynapseRuntime.create({
    workspaceDir: opts.workspace,
    configPath: opts.config,
    overrides: { logging: { level: "silent", pretty: false } },
  });
}

function resolveCliMainPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "main.js");
}

export function registerAutonomyAndDaemonCommands(program: Command, deps: AutonomyCliDeps): void {
  // --- Background Daemon ---
  const daemonCmd = program
    .command("daemon")
    .description(
      "Manage SYNAPSE single-instance background daemon (run, start, stop, status, logs)",
    );

  daemonCmd
    .command("run")
    .description("Run the SYNAPSE daemon in the foreground (recovers works and ticks Scheduler)")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--mode <mode>", "Autonomy mode (OBSERVE, PREPARE, EXECUTE)", "OBSERVE")
    .option("--once", "Run startup recovery + a single scheduler tick and exit cleanly")
    .option("--boot-recovery", "Record Windows boot event and apply missed-run policies safely")
    .option("--with-ui", "Hint flag indicating Workspace UI was requested on boot")
    .action(
      async (
        opts: BaseOpts & {
          mode: AutonomyMode;
          once?: boolean;
          bootRecovery?: boolean;
          withUi?: boolean;
        },
      ) => {
        const runtime = createRuntime(opts);
        try {
          runtime.daemon.setAutonomyMode(opts.mode);
          if (opts.bootRecovery) {
            runtime.windowsStartupManager.recordBootEvent(null);
          }
          await runtime.daemon.start();
          const runs = await runtime.daemon.tickOnce();
          deps.stdout(
            `SYNAPSE daemon running (pid=${process.pid}, mode=${opts.mode}, initialRuns=${runs.length})\n`,
          );

          if (opts.once) {
            await runtime.daemon.stop();
            return;
          }

          await new Promise<void>((resolve) => {
            let stopping = false;
            const shutdown = async () => {
              if (stopping) return;
              stopping = true;
              process.off("SIGINT", onSig);
              process.off("SIGTERM", onSig);
              try {
                await runtime.daemon.stop();
              } finally {
                resolve();
              }
            };
            const onSig = () => {
              void shutdown();
            };
            process.on("SIGINT", onSig);
            process.on("SIGTERM", onSig);
          });
        } finally {
          runtime.close();
        }
      },
    );

  daemonCmd
    .command("start")
    .description("Start SYNAPSE daemon detached in the background (single-instance protected)")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--mode <mode>", "Autonomy mode (OBSERVE, PREPARE, EXECUTE)", "OBSERVE")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts & { mode: AutonomyMode }) => {
      const runtime = createRuntime(opts);
      try {
        const current = runtime.daemon.getStatus();
        if (current.state === "RUNNING" && current.leaseActive && current.pidAlive) {
          deps.stderr(`Daemon já está em execução (pid=${String(current.pid)}).\n`);
          deps.setExitCode(1);
          return;
        }
        const spawned = DaemonProcessController.startDetached({
          cliEntryPath: resolveCliMainPath(),
          workspaceDir: runtime.config.workspaceDir,
          configPath: opts.config,
          autonomyMode: opts.mode,
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify({ started: true, pid: spawned.pid }, null, 2)}\n`);
        } else {
          deps.stdout(
            `SYNAPSE daemon iniciado em segundo plano (pid=${spawned.pid}, mode=${opts.mode}).\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  daemonCmd
    .command("stop")
    .description("Stop the running SYNAPSE background daemon gracefully")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const status = runtime.daemon.getStatus();
        if (!status.pid || !status.pidAlive) {
          deps.stdout("Nenhum daemon SYNAPSE em execução.\n");
          return;
        }
        const stopped = DaemonProcessController.stopPid(status.pid);
        deps.stdout(
          stopped
            ? `Sinal SIGTERM enviado ao daemon SYNAPSE (pid=${status.pid}).\n`
            : `Não foi possível sinalizar o processo pid=${status.pid}.\n`,
        );
      } finally {
        runtime.close();
      }
    });

  daemonCmd
    .command("install-startup")
    .description("Explicitly register optional per-user Windows logon startup (least privilege)")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--mode <mode>", "Startup mode (DAEMON_ONLY or DAEMON_AND_UI)", "DAEMON_ONLY")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts & { mode: WindowsStartupMode }) => {
      const runtime = createRuntime(opts);
      try {
        const status = runtime.windowsStartupManager.installStartup({
          mode: opts.mode,
          cliPath: resolveCliMainPath(),
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(status, null, 2)}\n`);
        } else {
          deps.stdout(
            `Windows startup installed: task=${status.taskName}, mode=${status.mode}, installed=${String(status.installed)}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  daemonCmd
    .command("uninstall-startup")
    .description("Remove per-user Windows logon startup registration safely")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const status = runtime.windowsStartupManager.uninstallStartup();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(status, null, 2)}\n`);
        } else {
          deps.stdout(
            `Windows startup uninstalled: task=${status.taskName}, installed=${String(status.installed)}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  daemonCmd
    .command("startup-status")
    .description("Check per-user Windows logon startup state and last boot status")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const status = runtime.windowsStartupManager.getStatus();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(status, null, 2)}\n`);
        } else {
          deps.stdout(
            `Windows Startup (${status.taskName}): supported=${String(status.supported)}, installed=${String(status.installed)}, enabled=${String(status.enabled)}, mode=${status.mode}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  daemonCmd
    .command("status")
    .description("Inspect SYNAPSE daemon state, single-instance lease, and resource snapshot")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const daemon = runtime.daemon.getStatus();
        const resources = runtime.resourceManager.getSnapshot();
        const optInStartupCmd = DaemonProcessController.buildOptInWindowsStartupCommand(
          resolveCliMainPath(),
          runtime.config.workspaceDir,
        );
        if (opts.json) {
          deps.stdout(
            `${JSON.stringify({ daemon, resources, optInWindowsStartupCommand: optInStartupCmd }, null, 2)}\n`,
          );
          return;
        }
        deps.stdout(
          `${[
            "SYNAPSE Daemon Status",
            `  State:         ${daemon.state}`,
            `  PID:           ${daemon.pid ?? "-"} (alive=${String(daemon.pidAlive)})`,
            `  Lease Active:  ${String(daemon.leaseActive)}`,
            `  Autonomy Mode: ${daemon.autonomyMode}`,
            `  Last Beat:     ${daemon.lastHeartbeatAt ?? "-"}`,
            `  Memory RSS:    ${resources.memoryRssMb} MB`,
            `  Daily Tokens:  ${resources.tokensUsedToday} / ${resources.limits.maxDailyTokens}`,
          ].join("\n")}\n`,
        );
      } finally {
        runtime.close();
      }
    });

  daemonCmd
    .command("logs")
    .description("Display recent SYNAPSE daemon log lines")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("-n, --lines <count>", "Number of lines", "50")
    .action((opts: BaseOpts & { lines: string }) => {
      const runtime = createRuntime(opts);
      try {
        const lines = runtime.daemon.readLogs(Number(opts.lines) || 50);
        if (lines.length === 0) {
          deps.stdout("Nenhum log de daemon registrado.\n");
          return;
        }
        deps.stdout(`${lines.join("\n")}\n`);
      } finally {
        runtime.close();
      }
    });

  // --- Persistent Scheduler ---
  const schedCmd = program
    .command("schedule")
    .description("Manage persistent SQLite schedules (list, add, pause, resume, run-now, history)");

  schedCmd
    .command("list")
    .description("List persisted schedules")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const schedules = runtime.scheduler.listSchedules();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(schedules, null, 2)}\n`);
          return;
        }
        if (schedules.length === 0) {
          deps.stdout("Nenhum agendamento cadastrado.\n");
          return;
        }
        for (const s of schedules) {
          deps.stdout(
            `${s.id.slice(0, 8)} | ${s.status.padEnd(9)} | ${s.jobKind.padEnd(15)} | ${s.scheduleKind.padEnd(8)} | ${s.autonomyMode.padEnd(7)} | next=${s.nextRunAt ?? "-"} | ${s.name}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  schedCmd
    .command("add")
    .description("Create a persistent schedule")
    .requiredOption("--name <name>", "Schedule name")
    .requiredOption("--objective <text>", "Schedule objective")
    .option(
      "--job <kind>",
      "WORK_PLAN | KNOWLEDGE_RADAR | DAILY_BRIEFING | LEARNING_REVIEW",
      "KNOWLEDGE_RADAR",
    )
    .option("--kind <kind>", "ONCE | INTERVAL | DAILY | WEEKLY | EVENT", "INTERVAL")
    .option("--interval <minutes>", "Interval in minutes (for INTERVAL)")
    .option("--time <HH:MM>", "Wall-clock time (for DAILY/WEEKLY)")
    .option("--mode <mode>", "OBSERVE | PREPARE | EXECUTE", "OBSERVE")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action(
      (
        opts: BaseOpts & {
          name: string;
          objective: string;
          job: ScheduleJobKind;
          kind: ScheduleKind;
          interval?: string;
          time?: string;
          mode: AutonomyMode;
        },
      ) => {
        const runtime = createRuntime(opts);
        try {
          const created = runtime.scheduler.createSchedule({
            name: opts.name,
            objective: opts.objective,
            jobKind: opts.job,
            scheduleKind: opts.kind,
            intervalMinutes: opts.interval
              ? Number(opts.interval)
              : opts.kind === "INTERVAL"
                ? 60
                : null,
            timeOfDay: opts.time ?? null,
            autonomyMode: opts.mode,
          });
          if (opts.json) {
            deps.stdout(`${JSON.stringify(created, null, 2)}\n`);
          } else {
            deps.stdout(
              `Agendamento criado: ${created.id} (${created.name}) -> next=${created.nextRunAt ?? "-"}\n`,
            );
          }
        } finally {
          runtime.close();
        }
      },
    );

  schedCmd
    .command("run-now")
    .description("Execute a schedule immediately via the governed dispatcher")
    .argument("<scheduleId>", "Schedule ID")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action(async (scheduleId: string, opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const run = await runtime.scheduler.runNow(scheduleId);
        if (opts.json) {
          deps.stdout(`${JSON.stringify(run, null, 2)}\n`);
        } else {
          deps.stdout(`Run ${run.id} -> ${run.status}: ${run.summary ?? run.error ?? ""}\n`);
        }
      } finally {
        runtime.close();
      }
    });

  // --- Autonomous Knowledge Radar & Daily Briefing ---
  const radarCmd = program
    .command("radar")
    .description("Execute Autonomous Knowledge Radar cycles");

  radarCmd
    .command("run")
    .description(
      "Run a full Knowledge Radar cycle (Sources -> Knowledge FTS5 -> Learning -> Daily Briefing)",
    )
    .option("--mode <mode>", "OBSERVE | PREPARE | EXECUTE", "OBSERVE")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action(async (opts: BaseOpts & { mode: AutonomyMode }) => {
      const runtime = createRuntime(opts);
      try {
        const report = await runtime.knowledgeRadar.runCycle({ autonomyMode: opts.mode });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          deps.stdout(
            `Knowledge Radar concluído: ${report.sourcesPolled} fonte(s), ${report.discoveredCount} descoberta(s), ${report.knowledgeCreated} novo(s) item(ns), ${report.goalsUpdated} trilha(s) atualizada(s), briefing=${report.briefing?.id.slice(0, 8) ?? "-"}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  const briefingCmd = program
    .command("briefing")
    .description("Generate, list, and export Daily Briefings");

  briefingCmd
    .command("generate")
    .description("Generate a new consolidated Daily Briefing")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const b = runtime.dailyBriefing.generate({ notify: true });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(b, null, 2)}\n`);
        } else {
          deps.stdout(`${b.markdown}\n`);
        }
      } finally {
        runtime.close();
      }
    });

  briefingCmd
    .command("list")
    .description("List historical Daily Briefings")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const list = runtime.dailyBriefing.list({ limit: 20 });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(list, null, 2)}\n`);
          return;
        }
        if (list.length === 0) {
          deps.stdout("Nenhum Daily Briefing registrado.\n");
          return;
        }
        for (const b of list) {
          deps.stdout(`${b.createdAt} | ${b.id.slice(0, 8)} | ${b.title}\n`);
        }
      } finally {
        runtime.close();
      }
    });
}
