import type { Command } from "commander";
import type { LogLevel } from "../../config/schema.js";
import type { ProjectStatus, WorkItemStatus, WorkPriority } from "../../kernel/work-types.js";
import type { IAgentProvider } from "../../modules/agent-gateway/index.js";
import type { IApprovalHandler } from "../../modules/security/index.js";
import type { ReconcileTaskDecision } from "../../modules/work-engine/index.js";
import { SynapseRuntime } from "../../runtime/runtime.js";
import { CliApprovalHandler } from "../prompts/cli-approval-handler.js";

export interface WorkCliDeps {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  approvalHandler?: IApprovalHandler;
  agentProvider?: IAgentProvider;
  setExitCode: (code: number) => void;
}

interface BaseOpts {
  workspace?: string;
  config?: string;
  logLevel?: LogLevel;
  json?: boolean;
}

function createRuntimeFromOpts(opts: BaseOpts, deps: WorkCliDeps): SynapseRuntime {
  return SynapseRuntime.create({
    workspaceDir: opts.workspace,
    configPath: opts.config,
    agentProvider: deps.agentProvider,
    overrides: opts.logLevel
      ? { logging: { level: opts.logLevel, pretty: false } }
      : { logging: { level: "silent", pretty: false } },
    approvalHandler:
      deps.approvalHandler ??
      ((cfg) => new CliApprovalHandler({ timeoutMs: cfg.security.approvalTimeoutMs })),
  });
}

function addBaseOptions(cmd: Command): Command {
  return cmd
    .option("-w, --workspace <dir>", "SYNAPSE state workspace directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--log-level <level>", "Override Pino log level (info, debug, warn, error, silent)")
    .option("--json", "Output full structured JSON result");
}

function collectList(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function registerProjectAndWorkCommands(program: Command, deps: WorkCliDeps): void {
  // --- Project Registry commands ---
  const projectCmd = program
    .command("project")
    .description("Manage registered projects and verify isolated workspaces");

  addBaseOptions(
    projectCmd
      .command("add")
      .description("Register a local project directory in SYNAPSE ProjectRegistry")
      .argument("<rootPath>", "Path to the project root directory")
      .requiredOption("-n, --name <name>", "Human-readable project name")
      .option("-d, --description <text>", "Project description", "")
      .option("--id <id>", "Optional explicit project identifier")
      .option("--stack <item>", "Technology stack tag (repeatable)", collectList, [] as string[])
      .option("--tag <tag>", "Project tag (repeatable)", collectList, [] as string[]),
  ).action(
    (
      rootPath: string,
      opts: BaseOpts & {
        name: string;
        description: string;
        id?: string;
        stack: string[];
        tag: string[];
      },
    ) => {
      const runtime = createRuntimeFromOpts(opts, deps);
      try {
        const project = runtime.projectRegistry.registerProject({
          id: opts.id,
          name: opts.name,
          rootPath,
          description: opts.description,
          metadata: {
            ...(opts.stack.length > 0 ? { stack: opts.stack } : {}),
            ...(opts.tag.length > 0 ? { tags: opts.tag } : {}),
          },
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(project, null, 2)}\n`);
          return;
        }
        deps.stdout(
          `Projeto registrado: ${project.name} (${project.id})\n` +
            `  Root: ${project.rootPath}\n` +
            `  Status: ${project.status}\n` +
            `  Policy: ${project.policyFilePath ?? "(padrao global)"}\n`,
        );
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    projectCmd
      .command("list")
      .description("List registered projects")
      .option("--all", "Include archived projects")
      .option("--status <status>", "Filter by status (ACTIVE, INACTIVE, ARCHIVED)"),
  ).action((opts: BaseOpts & { all?: boolean; status?: ProjectStatus }) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const projects = runtime.projectRegistry.listProjects({
        includeArchived: opts.all ?? false,
        status: opts.status,
      });
      if (opts.json) {
        deps.stdout(`${JSON.stringify(projects, null, 2)}\n`);
        return;
      }
      if (projects.length === 0) {
        deps.stdout("Nenhum projeto registrado.\n");
        return;
      }
      for (const p of projects) {
        deps.stdout(`${p.id} | ${p.status.padEnd(8)} | ${p.name} | ${p.rootPath}\n`);
      }
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    projectCmd
      .command("show")
      .description("Show project details and directory health check")
      .argument("<id>", "Project ID"),
  ).action((id: string, opts: BaseOpts) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const project = runtime.projectRegistry.getProjectOrThrow(id);
      const directoryCheck = runtime.projectRegistry.verifyProjectDirectory(id);
      const works = runtime.workEngine.listWorks({ projectId: id, limit: 20 });

      if (opts.json) {
        deps.stdout(
          `${JSON.stringify({ project, directoryCheck, worksCount: works.length }, null, 2)}\n`,
        );
        return;
      }
      deps.stdout(
        `Projeto: ${project.name} (${project.id})\n` +
          `  Status:      ${project.status}\n` +
          `  Diretorio:   ${project.rootPath}\n` +
          `  Valido:      ${directoryCheck.valid ? "sim" : `nao (${directoryCheck.reason ?? "invalido"})`}\n` +
          `  Policy:      ${directoryCheck.policyFilePath ?? "(padrao global)"}\n` +
          `  Trabalhos:   ${works.length}\n` +
          `  Descricao:   ${project.description || "(sem descricao)"}\n`,
      );
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    projectCmd
      .command("archive")
      .description("Archive a registered project")
      .argument("<id>", "Project ID"),
  ).action((id: string, opts: BaseOpts) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const archived = runtime.projectRegistry.archiveProject(id);
      if (opts.json) {
        deps.stdout(`${JSON.stringify(archived, null, 2)}\n`);
        return;
      }
      deps.stdout(`Projeto arquivado: ${archived.name} (${archived.id})\n`);
    } finally {
      runtime.close();
    }
  });

  // --- Work Management commands ---
  const workCmd = program
    .command("work")
    .description("Create, plan, inspect, execute, pause, resume, and cancel persistent works");

  addBaseOptions(
    workCmd
      .command("create")
      .description("Create a new persistent work item associated with a registered project")
      .requiredOption("-p, --project <projectId>", "Registered project ID")
      .requiredOption("-t, --title <title>", "Work title")
      .requiredOption("-o, --objective <objective>", "Work objective")
      .option("-d, --description <text>", "Optional detailed description", "")
      .option("--priority <priority>", "Priority (LOW, MEDIUM, HIGH, CRITICAL)", "MEDIUM"),
  ).action(
    (
      opts: BaseOpts & {
        project: string;
        title: string;
        objective: string;
        description: string;
        priority: WorkPriority;
      },
    ) => {
      const runtime = createRuntimeFromOpts(opts, deps);
      try {
        const created = runtime.workEngine.createWork({
          projectId: opts.project,
          title: opts.title,
          objective: opts.objective,
          description: opts.description,
          priority: opts.priority,
          actor: "cli-operator",
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(created, null, 2)}\n`);
          return;
        }
        deps.stdout(
          `Trabalho criado: ${created.title} (${created.id})\n` +
            `  Projeto:    ${created.projectId}\n` +
            `  Status:     ${created.status}\n` +
            `  Prioridade: ${created.priority}\n`,
        );
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    workCmd
      .command("list")
      .description("List persisted works")
      .option("-p, --project <projectId>", "Filter by project ID")
      .option("--status <status>", "Filter by work status")
      .option("-n, --limit <count>", "Maximum items to list", "20"),
  ).action((opts: BaseOpts & { project?: string; status?: WorkItemStatus; limit: string }) => {
    const limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      deps.stderr("Erro: --limit deve ser um inteiro >= 1.\n");
      deps.setExitCode(2);
      return;
    }

    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const works = runtime.workEngine.listWorks({
        projectId: opts.project,
        status: opts.status,
        limit,
      });
      if (opts.json) {
        deps.stdout(`${JSON.stringify(works, null, 2)}\n`);
        return;
      }
      if (works.length === 0) {
        deps.stdout("Nenhum trabalho registrado.\n");
        return;
      }
      for (const w of works) {
        deps.stdout(
          `${w.id} | ${w.status.padEnd(9)} | ${w.priority.padEnd(8)} | proj=${w.projectId} | ${w.title}\n`,
        );
      }
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    workCmd
      .command("show")
      .description("Show full details, plan, tasks, and report of a work item")
      .argument("<id>", "Work ID"),
  ).action((id: string, opts: BaseOpts) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const snapshot = runtime.workEngine.getWorkStatus(id);
      if (opts.json) {
        deps.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
        return;
      }
      deps.stdout(
        `Trabalho: ${snapshot.work.title} (${snapshot.work.id})\n` +
          `  Projeto:    ${snapshot.work.projectId}\n` +
          `  Status:     ${snapshot.work.status} (v${snapshot.work.version})\n` +
          `  Objetivo:   ${snapshot.work.objective}\n` +
          `  Resumo:     ${snapshot.report.summary}\n` +
          `  Tarefas (${snapshot.tasks.length}):\n`,
      );
      for (const t of snapshot.tasks) {
        deps.stdout(
          `    [${t.sequence}] ${t.planTaskKey} (${t.status}, attempts=${t.executionAttempts}) - ${t.title}\n`,
        );
      }
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    workCmd
      .command("plan")
      .description("Generate and persist a validated structured plan for a DRAFT work item")
      .argument("<id>", "Work ID")
      .option("--strategy <id>", "Planning strategy ID (default: deterministic)")
      .option(
        "--constraint <item>",
        "Planning constraint (repeatable, e.g. read-only, no-network)",
        collectList,
        [] as string[],
      ),
  ).action(async (id: string, opts: BaseOpts & { strategy?: string; constraint: string[] }) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const planned = await runtime.workEngine.planWork(id, {
        strategyId: opts.strategy,
        constraints: opts.constraint,
        actor: "cli-operator",
      });
      if (opts.json) {
        deps.stdout(`${JSON.stringify(planned, null, 2)}\n`);
        return;
      }
      deps.stdout(
        `Plano gerado para '${planned.work.title}' (${planned.work.status}): ${planned.tasks.length} tarefas.\n`,
      );
      for (const t of planned.tasks) {
        deps.stdout(
          `  [${t.sequence}] ${t.planTaskKey} (${t.status}) - ${t.title}` +
            `${t.dependencies.length > 0 ? ` [deps: ${t.dependencies.join(", ")}]` : ""}\n`,
        );
      }
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    workCmd
      .command("status")
      .description("Inspect current status, progress counts, and report of a work item")
      .argument("<id>", "Work ID"),
  ).action((id: string, opts: BaseOpts) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const snapshot = runtime.workEngine.getWorkStatus(id);
      if (opts.json) {
        deps.stdout(
          `${JSON.stringify(
            {
              workId: snapshot.work.id,
              projectId: snapshot.work.projectId,
              status: snapshot.work.status,
              version: snapshot.work.version,
              report: snapshot.report,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }
      deps.stdout(`${snapshot.work.id} | ${snapshot.work.status} | ${snapshot.report.summary}\n`);
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    workCmd
      .command("run")
      .description("Execute ready tasks of a READY or PAUSED work item")
      .argument("<id>", "Work ID")
      .option("--max-tasks <count>", "Maximum number of tasks to execute in this run")
      .option("--provider <id>", "Agent provider ID override")
      .option("--model <model>", "Agent model override"),
  ).action(
    async (
      id: string,
      opts: BaseOpts & { maxTasks?: string; provider?: string; model?: string },
    ) => {
      const maxTasks = opts.maxTasks !== undefined ? Number(opts.maxTasks) : undefined;
      if (maxTasks !== undefined && (!Number.isInteger(maxTasks) || maxTasks < 1)) {
        deps.stderr("Erro: --max-tasks deve ser um inteiro >= 1.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = createRuntimeFromOpts(opts, deps);
      try {
        const snapshot = await runtime.workEngine.runWork(id, {
          actor: "cli-operator",
          maxTasks,
          providerId: opts.provider,
          model: opts.model,
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
          return;
        }
        deps.stdout(`Execucao finalizada: ${snapshot.work.status} — ${snapshot.report.summary}\n`);
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    workCmd
      .command("pause")
      .description("Pause an active or ready work item")
      .argument("<id>", "Work ID")
      .option("--reason <text>", "Reason for pausing", "Paused via CLI"),
  ).action((id: string, opts: BaseOpts & { reason: string }) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const paused = runtime.workEngine.pauseWork(id, "cli-operator", opts.reason);
      if (opts.json) {
        deps.stdout(`${JSON.stringify(paused, null, 2)}\n`);
        return;
      }
      deps.stdout(`Trabalho pausado: ${paused.id} (${paused.status})\n`);
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    workCmd
      .command("resume")
      .description("Recover any interrupted state and resume a work item safely")
      .argument("<id>", "Work ID")
      .option("--max-tasks <count>", "Maximum number of tasks to execute in this resume")
      .option("--retry-failed", "Requeue retryable FAILED tasks before resuming")
      .option("--provider <id>", "Agent provider ID override")
      .option("--model <model>", "Agent model override"),
  ).action(
    async (
      id: string,
      opts: BaseOpts & {
        maxTasks?: string;
        retryFailed?: boolean;
        provider?: string;
        model?: string;
      },
    ) => {
      const maxTasks = opts.maxTasks !== undefined ? Number(opts.maxTasks) : undefined;
      if (maxTasks !== undefined && (!Number.isInteger(maxTasks) || maxTasks < 1)) {
        deps.stderr("Erro: --max-tasks deve ser um inteiro >= 1.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = createRuntimeFromOpts(opts, deps);
      try {
        const result = await runtime.workEngine.resumeWork(id, {
          actor: "cli-operator",
          maxTasks,
          retryFailedTasks: opts.retryFailed ?? false,
          providerId: opts.provider,
          model: opts.model,
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }
        deps.stdout(
          `Retomada concluida: ${result.snapshot.work.status} — ${result.snapshot.report.summary}\n`,
        );
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    workCmd
      .command("reconcile")
      .description("Reconcile an interrupted or waiting task with an explicit human decision")
      .argument("<workId>", "Work ID")
      .argument("<taskId>", "Task ID")
      .requiredOption("--decision <decision>", "Decision: retry, skip, fail, or cancel")
      .option("--note <text>", "Audit note for reconciliation", ""),
  ).action(
    (workId: string, taskId: string, opts: BaseOpts & { decision: string; note: string }) => {
      const allowed: readonly string[] = ["retry", "skip", "fail", "cancel"];
      if (!allowed.includes(opts.decision)) {
        deps.stderr("Erro: --decision deve ser um de: retry, skip, fail, cancel.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = createRuntimeFromOpts(opts, deps);
      try {
        const task = runtime.workEngine.reconcileTask(
          workId,
          taskId,
          opts.decision as ReconcileTaskDecision,
          "cli-operator",
          opts.note,
        );
        if (opts.json) {
          deps.stdout(`${JSON.stringify(task, null, 2)}\n`);
          return;
        }
        deps.stdout(`Tarefa reconciliada: ${task.planTaskKey} (${task.id}) -> ${task.status}\n`);
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    workCmd
      .command("cancel")
      .description("Cancel a work item and all non-terminal tasks")
      .argument("<id>", "Work ID")
      .option("--reason <text>", "Reason for cancellation", "Cancelled via CLI"),
  ).action((id: string, opts: BaseOpts & { reason: string }) => {
    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const cancelled = runtime.workEngine.cancelWork(id, "cli-operator", opts.reason);
      if (opts.json) {
        deps.stdout(`${JSON.stringify(cancelled, null, 2)}\n`);
        return;
      }
      deps.stdout(`Trabalho cancelado: ${cancelled.id} (${cancelled.status})\n`);
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    workCmd
      .command("history")
      .description("Display persisted lifecycle audit events for a work item")
      .argument("<id>", "Work ID")
      .option("-n, --limit <count>", "Maximum events to return", "50"),
  ).action((id: string, opts: BaseOpts & { limit: string }) => {
    const limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      deps.stderr("Erro: --limit deve ser um inteiro >= 1.\n");
      deps.setExitCode(2);
      return;
    }

    const runtime = createRuntimeFromOpts(opts, deps);
    try {
      const events = runtime.workEngine.getWorkHistory(id, limit);
      if (opts.json) {
        deps.stdout(`${JSON.stringify(events, null, 2)}\n`);
        return;
      }
      if (events.length === 0) {
        deps.stdout("Nenhum evento registrado para este trabalho.\n");
        return;
      }
      for (const ev of events) {
        deps.stdout(
          `${ev.createdAt} | ${ev.eventType.padEnd(18)} | actor=${ev.actor}${ev.taskId ? ` | task=${ev.taskId}` : ""}\n`,
        );
      }
    } finally {
      runtime.close();
    }
  });
}
