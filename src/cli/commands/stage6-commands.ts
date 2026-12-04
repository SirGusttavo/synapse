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
        // Validate bound actor exists, is active, and is NOT HUMAN (MCP STDIO refuses HUMAN binding)
        const bound = runtime.actorRegistry.resolveVerifiedPrincipal(opts.actor);
        if (bound.actorKind === "HUMAN") {
          ctx.stderr(
            `[POLICY_DENIED] HUMAN principal '${bound.actorId}' cannot be bound to automated MCP STDIO server.\n`,
          );
          ctx.setExitCode(126);
          return;
        }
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

  const handoff = program
    .command("handoff")
    .description("Export, verify, and import portable ChatGPT Handoff Packages");

  handoff
    .command("keygen")
    .description(
      "Generate an Ed25519 Handoff signing keypair (private key stored ONLY in OS CredentialVault)",
    )
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--owner <actorId>", "Actor ID that owns this signing key", "antigravity-implementer")
    .option("--operator <actorId>", "Operator actor ID authorizing key generation", "human-owner")
    .action((opts: { workspace?: string; owner: string; operator: string }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: { logging: { level: "silent", pretty: false } },
      });
      try {
        const key = runtime.handoffSigningKeys.generateSigningKey({
          ownerActorId: opts.owner,
          operatorActorId: opts.operator,
        });
        const pub = runtime.handoffSigningKeys.exportPublicKey(key.keyId);
        ctx.stdout(`${JSON.stringify(pub, null, 2)}\n`);
        ctx.setExitCode(0);
      } finally {
        runtime.close();
      }
    });

  handoff
    .command("pubkey <keyId>")
    .description(
      "Export public key metadata and SPKI PEM for external verification (never exports private key)",
    )
    .option("-w, --workspace <dir>", "Workspace root directory")
    .action((keyId: string, opts: { workspace?: string }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: { logging: { level: "silent", pretty: false } },
      });
      try {
        const pub = runtime.handoffSigningKeys.exportPublicKey(keyId);
        ctx.stdout(`${JSON.stringify(pub, null, 2)}\n`);
        ctx.setExitCode(0);
      } finally {
        runtime.close();
      }
    });

  handoff
    .command("export")
    .description(
      "Export a redacted, SHA-256-verified (and optionally Ed25519-signed) Handoff Package",
    )
    .requiredOption("-o, --out <dir>", "Destination package directory")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--project <projectId>", "Project ID")
    .option("--workorder <orderId>", "Associated WorkOrder ID")
    .option(
      "--sign-key <keyId>",
      "Ed25519 keyId to cryptographically sign the package (schema v2.0.0)",
    )
    .option("--actor <actorId>", "Actor principal ID", "antigravity-implementer")
    .action(
      (opts: {
        out: string;
        workspace?: string;
        project?: string;
        workorder?: string;
        signKey?: string;
        actor: string;
      }) => {
        const runtime = SynapseRuntime.create({
          workspaceDir: opts.workspace,
          overrides: { logging: { level: "silent", pretty: false } },
        });
        try {
          const result = runtime.handoffPackage.exportPackage({
            outputDir: opts.out,
            actorId: opts.actor,
            projectId: opts.project ?? null,
            workOrderId: opts.workorder ?? null,
            signingKeyId: opts.signKey ?? null,
          });
          ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
          ctx.setExitCode(0);
        } finally {
          runtime.close();
        }
      },
    );

  handoff
    .command("verify <packageDir>")
    .description("Verify schema, SHA-256 hashes, unexpected files, and prompt injection")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .action((packageDir: string, opts: { workspace?: string }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: { logging: { level: "silent", pretty: false } },
      });
      try {
        const result = runtime.handoffPackage.verifyPackage(packageDir);
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
        ctx.setExitCode(result.valid ? 0 : 1);
      } finally {
        runtime.close();
      }
    });

  handoff
    .command("import <packageDir>")
    .description("Verify and import an untrusted Handoff Package into SYNAPSE")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--origin <label>", "Source origin label", "external-handoff")
    .option("--actor <actorId>", "Actor principal ID", "antigravity-implementer")
    .option("--register-workorder", "Register WorkOrder from package into ledger", false)
    .action(
      (
        packageDir: string,
        opts: {
          workspace?: string;
          origin: string;
          actor: string;
          registerWorkorder?: boolean;
        },
      ) => {
        const runtime = SynapseRuntime.create({
          workspaceDir: opts.workspace,
          overrides: { logging: { level: "silent", pretty: false } },
        });
        try {
          const result = runtime.handoffPackage.importPackage({
            packageDir,
            actorId: opts.actor,
            sourceOrigin: opts.origin,
            registerWorkOrder: opts.registerWorkorder === true,
          });
          ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
          ctx.setExitCode(0);
        } finally {
          runtime.close();
        }
      },
    );

  const obsidian = program
    .command("obsidian")
    .description("Configurable Obsidian Vault Bridge (export & opt-in #synapse-input import)");

  obsidian
    .command("export")
    .description("Export SYNAPSE state, ADRs, WorkOrders, and Knowledge into an Obsidian vault")
    .requiredOption("--vault <path>", "Explicit Obsidian vault directory path")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--folder <name>", "Target folder inside vault", "SYNAPSE")
    .option("--actor <actorId>", "Actor principal ID", "antigravity-implementer")
    .action((opts: { vault: string; workspace?: string; folder: string; actor: string }) => {
      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        overrides: { logging: { level: "silent", pretty: false } },
      });
      try {
        const result = runtime.obsidianBridge.exportToVault({
          config: { vaultPath: opts.vault, targetFolder: opts.folder },
          actorId: opts.actor,
        });
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
        ctx.setExitCode(0);
      } finally {
        runtime.close();
      }
    });

  obsidian
    .command("import")
    .description("Opt-in reverse import of #synapse-input notes from an Obsidian vault")
    .requiredOption("--vault <path>", "Explicit Obsidian vault directory path")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("--tag <tag>", "Required opt-in tag", "#synapse-input")
    .option("--actor <actorId>", "Actor principal ID", "human-owner")
    .option("--confirm-opt-in", "Explicitly enable reverse import", false)
    .action(
      (opts: {
        vault: string;
        workspace?: string;
        tag: string;
        actor: string;
        confirmOptIn?: boolean;
      }) => {
        const runtime = SynapseRuntime.create({
          workspaceDir: opts.workspace,
          overrides: { logging: { level: "silent", pretty: false } },
        });
        try {
          const result = runtime.obsidianBridge.importTaggedNotes({
            config: {
              vaultPath: opts.vault,
              importTag: opts.tag,
              allowReverseImport: opts.confirmOptIn === true,
            },
            actorId: opts.actor,
          });
          ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
          ctx.setExitCode(0);
        } finally {
          runtime.close();
        }
      },
    );
}
