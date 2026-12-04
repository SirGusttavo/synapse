import type { Command } from "commander";
import { McpStdioTransport } from "../../modules/mcp-server/index.js";
import { SynapseRuntime } from "../../runtime/runtime.js";

export interface Stage6CommandContext {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
}

export function registerStage6Commands(program: Command, ctx: Stage6CommandContext): void {
  const mcp = program
    .command("mcp")
    .description("Governed local Model Context Protocol (MCP) STDIO server");

  mcp
    .command("serve")
    .description("Start the SYNAPSE local MCP server over STDIO (JSON-RPC 2.0)")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--db <path>", "SQLite database path override")
    .option(
      "--actor <actorId>",
      "Server-bound ActorPrincipal identifier",
      "antigravity-implementer",
    )
    .action(async (opts: { workspace?: string; db?: string; actor: string }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: {
          ...(opts.db ? { dbPath: opts.db } : {}),
          // STDIO transport requires stdout exclusively for JSON-RPC 2.0 frames
          logging: { level: "silent", pretty: false },
        },
      });

      try {
        // Validate bound actor exists and is active before serving
        runtime.actorRegistry.resolveVerifiedPrincipal(opts.actor);
        const server = runtime.createMcpServer({ actorId: opts.actor });
        const transport = new McpStdioTransport({
          server,
          onError: (err) => {
            ctx.stderr(`[MCP_ERROR] ${err instanceof Error ? err.message : String(err)}\n`);
          },
        });
        await transport.start();
        ctx.setExitCode(0);
      } finally {
        runtime.close();
      }
    });

  const workorder = program
    .command("workorder")
    .description("Inspect and manage Multi-Agent Handoff Ledger WorkOrders");

  workorder
    .command("list")
    .description("List WorkOrders in the Handoff Ledger")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--project <projectId>", "Filter by project ID")
    .option("--json", "Output JSON")
    .action((opts: { workspace?: string; project?: string; json?: boolean }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: { logging: { level: "silent", pretty: false } },
      });
      try {
        const orders = runtime.handoffLedger.listWorkOrders({
          projectId: opts.project,
          limit: 50,
        });
        if (opts.json) {
          ctx.stdout(`${JSON.stringify(orders, null, 2)}\n`);
        } else if (orders.length === 0) {
          ctx.stdout("No WorkOrders recorded in the Handoff Ledger.\n");
        } else {
          for (const o of orders) {
            ctx.stdout(
              `${o.orderId} [${o.status}] (${o.riskLevel}) ${o.objective} -> ${o.assignedTo ?? "unassigned"}\n`,
            );
          }
        }
        ctx.setExitCode(0);
      } finally {
        runtime.close();
      }
    });

  workorder
    .command("inspect <orderId>")
    .description("Inspect a WorkOrder with receipts, review verdicts, and transitions")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .action((orderId: string, opts: { workspace?: string }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: { logging: { level: "silent", pretty: false } },
      });
      try {
        const details = runtime.handoffLedger.getWorkOrderDetails(orderId);
        if (!details) {
          ctx.stderr(`WorkOrder '${orderId}' not found.\n`);
          ctx.setExitCode(1);
          return;
        }
        ctx.stdout(`${JSON.stringify(details, null, 2)}\n`);
        ctx.setExitCode(0);
      } finally {
        runtime.close();
      }
    });
}
