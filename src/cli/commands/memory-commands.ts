import type { Command } from "commander";
import type { LogLevel } from "../../config/schema.js";
import type { MemoryCategory, MemoryOrigin } from "../../kernel/work-types.js";
import { SynapseRuntime } from "../../runtime/runtime.js";

export interface MemoryCliDeps {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
}

interface BaseMemoryOpts {
  workspace?: string;
  config?: string;
  logLevel?: LogLevel;
  json?: boolean;
}

function addBaseOptions(cmd: Command): Command {
  return cmd
    .option("-w, --workspace <dir>", "SYNAPSE state workspace directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--log-level <level>", "Override Pino log level (info, debug, warn, error, silent)")
    .option("--json", "Output structured JSON");
}

function createRuntime(opts: BaseMemoryOpts): SynapseRuntime {
  return SynapseRuntime.create({
    workspaceDir: opts.workspace,
    configPath: opts.config,
    overrides: opts.logLevel
      ? { logging: { level: opts.logLevel, pretty: false } }
      : { logging: { level: "silent", pretty: false } },
  });
}

export function registerMemoryCommands(program: Command, deps: MemoryCliDeps): void {
  const memoryCmd = program
    .command("memory")
    .description("Manage project-scoped persistent memories in SQLite MemoryStore");

  addBaseOptions(
    memoryCmd
      .command("list")
      .description("List memories for a registered project")
      .requiredOption("-p, --project <projectId>", "Project ID")
      .option("--category <category>", "Filter by MemoryCategory")
      .option("--origin <origin>", "Filter by origin (OBSERVED, INFERRED, USER_PROVIDED)")
      .option("--status <status>", "Filter by status (ACTIVE, INVALIDATED, ALL)", "ACTIVE")
      .option("--work <workId>", "Filter by associated work ID")
      .option("-n, --limit <count>", "Maximum entries to return", "50"),
  ).action(
    (
      opts: BaseMemoryOpts & {
        project: string;
        category?: MemoryCategory;
        origin?: MemoryOrigin;
        status: string;
        work?: string;
        limit: string;
      },
    ) => {
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        deps.stderr("Erro: --limit deve ser um inteiro >= 1.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = createRuntime(opts);
      try {
        runtime.projectRegistry.getProjectOrThrow(opts.project);
        const includeInvalidated = opts.status === "ALL" || opts.status === "INVALIDATED";
        let entries = runtime.memoryStore.listByProject(opts.project, {
          category: opts.category,
          origin: opts.origin,
          workId: opts.work,
          includeInvalidated,
          limit,
        });
        if (opts.status === "INVALIDATED") {
          entries = entries.filter((e) => e.status === "INVALIDATED");
        }

        if (opts.json) {
          deps.stdout(`${JSON.stringify(entries, null, 2)}\n`);
          return;
        }
        if (entries.length === 0) {
          deps.stdout("Nenhuma memoria encontrada para este projeto.\n");
          return;
        }
        for (const e of entries) {
          deps.stdout(
            `${e.id} | ${e.status.padEnd(11)} | ${e.category.padEnd(19)} | ${e.origin.padEnd(13)} | ${e.title}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    memoryCmd
      .command("search")
      .description("Search project memories by text query")
      .argument("<query>", "Search term")
      .requiredOption("-p, --project <projectId>", "Project ID")
      .option("--category <category>", "Filter by MemoryCategory")
      .option("--origin <origin>", "Filter by origin (OBSERVED, INFERRED, USER_PROVIDED)")
      .option("--include-invalidated", "Include invalidated memories")
      .option("-n, --limit <count>", "Maximum entries to return", "30"),
  ).action(
    (
      query: string,
      opts: BaseMemoryOpts & {
        project: string;
        category?: MemoryCategory;
        origin?: MemoryOrigin;
        includeInvalidated?: boolean;
        limit: string;
      },
    ) => {
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        deps.stderr("Erro: --limit deve ser um inteiro >= 1.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = createRuntime(opts);
      try {
        runtime.projectRegistry.getProjectOrThrow(opts.project);
        const entries = runtime.memoryStore.listByProject(opts.project, {
          category: opts.category,
          origin: opts.origin,
          includeInvalidated: opts.includeInvalidated ?? false,
          searchText: query,
          limit,
        });

        if (opts.json) {
          deps.stdout(`${JSON.stringify(entries, null, 2)}\n`);
          return;
        }
        if (entries.length === 0) {
          deps.stdout(`Nenhuma memoria encontrada para "${query}".\n`);
          return;
        }
        for (const e of entries) {
          deps.stdout(`${e.id} | ${e.category} | ${e.origin} | ${e.title}\n`);
        }
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    memoryCmd
      .command("show")
      .description("Display full details of a project memory entry")
      .argument("<id>", "Memory entry ID")
      .requiredOption("-p, --project <projectId>", "Project ID"),
  ).action((id: string, opts: BaseMemoryOpts & { project: string }) => {
    const runtime = createRuntime(opts);
    try {
      const entry = runtime.memoryStore.getById(opts.project, id);
      if (!entry) {
        deps.stderr(`Memoria '${id}' nao encontrada no projeto '${opts.project}'.\n`);
        deps.setExitCode(1);
        return;
      }
      if (opts.json) {
        deps.stdout(`${JSON.stringify(entry, null, 2)}\n`);
        return;
      }
      deps.stdout(
        `Memoria: ${entry.title} (${entry.id})\n` +
          `  Projeto:    ${entry.projectId}\n` +
          `  Categoria:  ${entry.category}\n` +
          `  Origem:     ${entry.origin} (src: ${entry.sourceRef})\n` +
          `  Status:     ${entry.status}${entry.invalidatedReason ? ` (${entry.invalidatedReason})` : ""}\n` +
          `  Atualizada: ${entry.updatedAt}\n` +
          `\n${entry.content}\n`,
      );
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    memoryCmd
      .command("add")
      .description("Record a new sanitized memory entry for a project")
      .requiredOption("-p, --project <projectId>", "Project ID")
      .requiredOption("--category <category>", "Memory category")
      .requiredOption("-t, --title <title>", "Short title")
      .requiredOption("--content <text>", "Memory content (automatically redacted before saving)")
      .option("--origin <origin>", "OBSERVED, INFERRED, or USER_PROVIDED", "USER_PROVIDED")
      .option("--source <ref>", "Origin reference (e.g. user:cli, file:README.md)", "user:cli")
      .option("--work <workId>", "Optional associated work ID"),
  ).action(
    (
      opts: BaseMemoryOpts & {
        project: string;
        category: MemoryCategory;
        title: string;
        content: string;
        origin: MemoryOrigin;
        source: string;
        work?: string;
      },
    ) => {
      const runtime = createRuntime(opts);
      try {
        runtime.projectRegistry.getProjectOrThrow(opts.project);
        const created = runtime.memoryStore.record({
          projectId: opts.project,
          workId: opts.work ?? null,
          category: opts.category,
          title: opts.title,
          content: opts.content,
          origin: opts.origin,
          sourceRef: opts.source,
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(created, null, 2)}\n`);
          return;
        }
        deps.stdout(`Memoria registrada: ${created.title} (${created.id})\n`);
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    memoryCmd
      .command("update")
      .description("Update an active memory entry")
      .argument("<id>", "Memory entry ID")
      .requiredOption("-p, --project <projectId>", "Project ID")
      .option("--category <category>", "New category")
      .option("-t, --title <title>", "New title")
      .option("--content <text>", "New content")
      .option("--origin <origin>", "New origin")
      .option("--source <ref>", "New source reference"),
  ).action(
    (
      id: string,
      opts: BaseMemoryOpts & {
        project: string;
        category?: MemoryCategory;
        title?: string;
        content?: string;
        origin?: MemoryOrigin;
        source?: string;
      },
    ) => {
      const runtime = createRuntime(opts);
      try {
        const updated = runtime.memoryStore.update(opts.project, id, {
          ...(opts.category !== undefined ? { category: opts.category } : {}),
          ...(opts.title !== undefined ? { title: opts.title } : {}),
          ...(opts.content !== undefined ? { content: opts.content } : {}),
          ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
          ...(opts.source !== undefined ? { sourceRef: opts.source } : {}),
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(updated, null, 2)}\n`);
          return;
        }
        deps.stdout(`Memoria atualizada: ${updated.title} (${updated.id})\n`);
      } finally {
        runtime.close();
      }
    },
  );

  addBaseOptions(
    memoryCmd
      .command("invalidate")
      .description("Logically invalidate an obsolete or incorrect memory entry")
      .argument("<id>", "Memory entry ID")
      .requiredOption("-p, --project <projectId>", "Project ID")
      .requiredOption("--reason <text>", "Audit reason for invalidation"),
  ).action((id: string, opts: BaseMemoryOpts & { project: string; reason: string }) => {
    const runtime = createRuntime(opts);
    try {
      const invalidated = runtime.memoryStore.invalidate(opts.project, id, opts.reason);
      if (opts.json) {
        deps.stdout(`${JSON.stringify(invalidated, null, 2)}\n`);
        return;
      }
      deps.stdout(`Memoria invalidada: ${invalidated.id} (${invalidated.invalidatedReason})\n`);
    } finally {
      runtime.close();
    }
  });

  addBaseOptions(
    memoryCmd
      .command("export")
      .description("Export active project memories in Markdown or JSON format")
      .requiredOption("-p, --project <projectId>", "Project ID")
      .option("--format <format>", "Output format (markdown | json)", "markdown")
      .option("--include-invalidated", "Include invalidated entries (JSON format)")
      .option("-n, --limit <count>", "Maximum entries to export", "100"),
  ).action(
    (
      opts: BaseMemoryOpts & {
        project: string;
        format: string;
        includeInvalidated?: boolean;
        limit: string;
      },
    ) => {
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        deps.stderr("Erro: --limit deve ser um inteiro >= 1.\n");
        deps.setExitCode(2);
        return;
      }
      if (opts.format !== "markdown" && opts.format !== "json") {
        deps.stderr("Erro: --format deve ser 'markdown' ou 'json'.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = createRuntime(opts);
      try {
        runtime.projectRegistry.getProjectOrThrow(opts.project);
        if (opts.json || opts.format === "json") {
          const out = runtime.memoryStore.exportJsonSummary(opts.project, {
            includeInvalidated: opts.includeInvalidated ?? false,
            limit,
          });
          deps.stdout(`${out}\n`);
          return;
        }
        const md = runtime.memoryStore.exportMarkdownSummary(opts.project, limit);
        deps.stdout(md);
      } finally {
        runtime.close();
      }
    },
  );
}
