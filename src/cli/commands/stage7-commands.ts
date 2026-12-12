import type { Command } from "commander";
import { z } from "zod";
import type {
  ModelTaskProfile,
  OrchestrationAutonomyLevel,
  OrchestrationStrategyKind,
  RoutingMode,
} from "../../kernel/index.js";
import { SynapseRuntime } from "../../runtime/runtime.js";

const CliProfileSchema = z.enum([
  "CLASSIFICATION",
  "STRUCTURED_EXTRACTION",
  "SUMMARIZATION",
  "COMPLEX_PLANNING",
  "CODE_ANALYSIS",
  "EXERCISE_GENERATION",
  "DEEP_RESEARCH",
  "EMBEDDINGS",
]);

const CliRoutingModeSchema = z.enum([
  "AUTO",
  "PREFERRED_PROVIDER",
  "PREFERRED_MODEL",
  "LOCAL_FIRST",
  "COST_OPTIMIZED",
  "QUALITY_OPTIMIZED",
  "LOW_LATENCY",
  "PRIVACY_FIRST",
  "MANUAL",
]);

export interface Stage7CliContext {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
}

function createStage7Runtime(opts: { workspace?: string; config?: string; json?: boolean }) {
  return SynapseRuntime.create({
    workspaceDir: opts.workspace,
    configPath: opts.config,
    overrides: opts.json ? { logging: { level: "silent", pretty: false } } : undefined,
  });
}

export function registerStage7Commands(program: Command, ctx: Stage7CliContext): void {
  const modelsCmd = program
    .command("models")
    .description("Inspect Stage 7 Model Catalog, provider health, and deterministic model routing");

  modelsCmd
    .command("list")
    .description(
      "List models in the ModelCatalog with capabilities and pricing verification status",
    )
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--provider <id>", "Filter by provider ID")
    .option("--json", "Output JSON")
    .action(
      async (opts: { workspace?: string; config?: string; provider?: string; json?: boolean }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const models = runtime.modelCatalog.listModels({
            providerId: opts.provider,
            enabledOnly: true,
          });
          if (opts.json) {
            ctx.stdout(`${JSON.stringify({ models }, null, 2)}\n`);
          } else {
            for (const m of models) {
              const price = m.isPaid
                ? m.pricing.verified
                  ? `$${m.pricing.inputPerMillionUsd}/$${m.pricing.outputPerMillionUsd} per 1M`
                  : "UNKNOWN (unpriced)"
                : "FREE_LOCAL";
              ctx.stdout(
                `${m.providerId}/${m.id} | ${m.qualityTier} | ${m.speedTier} | ${m.privacyClass} | ${price}\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  modelsCmd
    .command("route <profile>")
    .description("Evaluate deterministic ModelRouter selection for a profile and routing mode")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--mode <mode>", "Routing mode (AUTO, LOCAL_FIRST, PRIVACY_FIRST, etc.)", "AUTO")
    .option("--provider <id>", "Preferred or manual provider ID")
    .option("--model <id>", "Preferred or manual model ID")
    .option("--json", "Output JSON")
    .action(
      async (
        profile: string,
        opts: {
          workspace?: string;
          config?: string;
          mode: string;
          provider?: string;
          model?: string;
          json?: boolean;
        },
      ) => {
        const parsedProfile = CliProfileSchema.safeParse(profile);
        if (!parsedProfile.success) {
          ctx.stderr(
            `Invalid profile '${profile}'. Expected one of: ${CliProfileSchema.options.join(", ")}\n`,
          );
          ctx.setExitCode(1);
          return;
        }
        const parsedMode = CliRoutingModeSchema.safeParse(opts.mode);
        if (!parsedMode.success) {
          ctx.stderr(
            `Invalid routing mode '${opts.mode}'. Expected one of: ${CliRoutingModeSchema.options.join(", ")}\n`,
          );
          ctx.setExitCode(1);
          return;
        }

        const runtime = createStage7Runtime(opts);
        try {
          const decision = runtime.modelRouter.route(
            {
              profile: parsedProfile.data as ModelTaskProfile,
              mode: parsedMode.data as RoutingMode,
              preferredProviderId: parsedMode.data === "MANUAL" ? undefined : opts.provider,
              preferredModelId: parsedMode.data === "MANUAL" ? undefined : opts.model,
              manualProviderId: parsedMode.data === "MANUAL" ? opts.provider : undefined,
              manualModelId: parsedMode.data === "MANUAL" ? opts.model : undefined,
            },
            { emitEvent: false },
          );
          if (opts.json) {
            ctx.stdout(`${JSON.stringify(decision, null, 2)}\n`);
          } else {
            ctx.stdout(
              `Selected: ${decision.selected ? `${decision.providerId}/${decision.modelId}` : "NONE"}\n` +
                `Mode: ${decision.mode} | Locality: ${decision.locality} | Cost: ${decision.costStatus}\n` +
                `Reason: ${decision.reason}\n`,
            );
          }
          ctx.setExitCode(decision.selected ? 0 : 1);
        } finally {
          await runtime.dispose();
        }
      },
    );

  const agentsCmd = program
    .command("agents")
    .description("Inspect specialized Stage 7 SYNAPSE agents bound to ActorRegistry");

  agentsCmd
    .command("list")
    .description("List registered specialized agents and their governed scopes")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--json", "Output JSON")
    .action(async (opts: { workspace?: string; config?: string; json?: boolean }) => {
      const runtime = createStage7Runtime(opts);
      try {
        const agents = runtime.agentRegistry.listAgents();
        if (opts.json) {
          ctx.stdout(`${JSON.stringify({ agents }, null, 2)}\n`);
        } else {
          for (const a of agents) {
            ctx.stdout(
              `${a.id} (${a.role}) | status=${a.status} | actor=${a.actorId} | routing=${a.modelPreferences.routingMode}\n`,
            );
          }
        }
        ctx.setExitCode(0);
      } finally {
        await runtime.dispose();
      }
    });

  const orchCmd = program
    .command("orchestrate")
    .description("Run and inspect governed Stage 7 multi-agent orchestrations");

  orchCmd
    .command("run <objective>")
    .description("Start a governed multi-agent orchestration for a registered project")
    .requiredOption("--project <id>", "Target registered project ID")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option(
      "--strategy <strategy>",
      "SEQUENTIAL | PARALLEL | HIERARCHICAL | REVIEW_BASED | CONSENSUS",
    )
    .option("--mode <routingMode>", "Routing mode (default AUTO)", "AUTO")
    .option("--autonomy <level>", "OBSERVE | ASSIST | SUPERVISED | AUTONOMOUS", "SUPERVISED")
    .option("--json", "Output JSON")
    .action(
      async (
        objective: string,
        opts: {
          project: string;
          workspace?: string;
          config?: string;
          strategy?: string;
          mode: string;
          autonomy: string;
          json?: boolean;
        },
      ) => {
        const parsedMode = CliRoutingModeSchema.safeParse(opts.mode);
        if (!parsedMode.success) {
          ctx.stderr(`Invalid routing mode '${opts.mode}'\n`);
          ctx.setExitCode(1);
          return;
        }
        const runtime = createStage7Runtime(opts);
        try {
          const run = await runtime.multiAgentOrchestrator.startAndRun(
            {
              projectId: opts.project,
              objective,
              strategy: opts.strategy as OrchestrationStrategyKind | undefined,
              routingMode: parsedMode.data as RoutingMode,
              autonomyLevel: opts.autonomy as OrchestrationAutonomyLevel,
            },
            { initiatedBy: "cli-operator" },
          );
          if (opts.json) {
            ctx.stdout(`${JSON.stringify(run, null, 2)}\n`);
          } else {
            ctx.stdout(
              `Run: ${run.id} | Status: ${run.status} | Strategy: ${run.strategy}\n` +
                `WorkOrder: ${run.workOrderId} | ReviewApproved: ${run.reviewApproved}\n`,
            );
          }
          ctx.setExitCode(run.status === "COMPLETED" ? 0 : 1);
        } finally {
          await runtime.dispose();
        }
      },
    );

  orchCmd
    .command("list")
    .description("List persisted multi-agent orchestration runs")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--project <id>", "Filter by project ID")
    .option("--json", "Output JSON")
    .action(
      async (opts: { workspace?: string; config?: string; project?: string; json?: boolean }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const runs = runtime.multiAgentOrchestrator.listRuns({ projectId: opts.project });
          if (opts.json) {
            ctx.stdout(`${JSON.stringify({ runs }, null, 2)}\n`);
          } else {
            for (const r of runs) {
              ctx.stdout(
                `${r.id} | ${r.status} | ${r.strategy} | workOrder=${r.workOrderId} | ${r.objective.slice(0, 70)}\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  orchCmd
    .command("show <runId>")
    .description("Inspect a persisted multi-agent orchestration run and checkpoints")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--json", "Output JSON")
    .action(
      async (runId: string, opts: { workspace?: string; config?: string; json?: boolean }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const run = runtime.multiAgentOrchestrator.getRun(runId);
          if (!run) {
            ctx.stderr(`Orchestration run '${runId}' not found\n`);
            ctx.setExitCode(1);
            return;
          }
          const checkpoints = runtime.multiAgentOrchestrator.listCheckpoints(run.id);
          if (opts.json) {
            ctx.stdout(`${JSON.stringify({ run, checkpoints }, null, 2)}\n`);
          } else {
            ctx.stdout(
              `Run ${run.id} (${run.status}) | WorkOrder: ${run.workOrderId} | Nodes: ${run.nodes.length} | Handoffs: ${run.handoffs.length}\n`,
            );
            for (const node of run.nodes) {
              ctx.stdout(
                `  - [${node.status}] ${node.key} (${node.assignedRole}/${node.assignedAgentId})\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  orchCmd
    .command("cancel <runId>")
    .description("Cancel an active or waiting multi-agent orchestration run")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--reason <text>", "Cancellation reason", "Cancelled via CLI")
    .option("--json", "Output JSON")
    .action(
      async (
        runId: string,
        opts: { workspace?: string; config?: string; reason: string; json?: boolean },
      ) => {
        const runtime = createStage7Runtime(opts);
        try {
          const run = runtime.multiAgentOrchestrator.cancelRun(runId, opts.reason, "cli-operator");
          if (opts.json) {
            ctx.stdout(`${JSON.stringify(run, null, 2)}\n`);
          } else {
            ctx.stdout(`Cancelled run ${run.id} (status=${run.status})\n`);
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  orchCmd
    .command("recover <runId>")
    .description("Recover a paused, waiting-approval, or failed multi-agent orchestration run")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--json", "Output JSON")
    .action(
      async (runId: string, opts: { workspace?: string; config?: string; json?: boolean }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const run = await runtime.multiAgentOrchestrator.recoverRun(runId, {
            initiatedBy: "cli-operator",
          });
          if (opts.json) {
            ctx.stdout(`${JSON.stringify(run, null, 2)}\n`);
          } else {
            ctx.stdout(
              `Recovered run ${run.id} | Status: ${run.status} | ReviewApproved: ${run.reviewApproved}\n`,
            );
          }
          ctx.setExitCode(run.status === "COMPLETED" ? 0 : 1);
        } finally {
          await runtime.dispose();
        }
      },
    );

  // Stage 7.3: Provider Compatibility & Validation CLI
  modelsCmd
    .command("compatibility")
    .description("List persisted Provider Compatibility Matrix records")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--provider <id>", "Filter by provider ID")
    .option("--json", "Output JSON")
    .action(
      async (opts: { workspace?: string; config?: string; provider?: string; json?: boolean }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const records = runtime.providerValidation.listCompatibilityMatrix({
            providerId: opts.provider,
          });
          if (opts.json) {
            ctx.stdout(`${JSON.stringify({ records }, null, 2)}\n`);
          } else if (records.length === 0) {
            ctx.stdout("No compatibility records persisted yet. Run 'synapse models validate'.\n");
          } else {
            for (const r of records) {
              ctx.stdout(
                `${r.providerId}/${r.modelId} | ${r.locality} | auth=${r.authentication} | gen=${r.generation} | stream=${r.streaming} | tools=${r.toolCalling} | cost=${r.costStatus} | conf=${r.confidence}\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  modelsCmd
    .command("validate")
    .description(
      "Run safe provider readiness & compatibility validation (never auto-runs paid APIs)",
    )
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--provider <id>", "Validate a single provider ID")
    .option("--live-local", "Opt in to probe local loopback providers (e.g. Ollama)", false)
    .option("--json", "Output JSON")
    .action(
      async (opts: {
        workspace?: string;
        config?: string;
        provider?: string;
        liveLocal?: boolean;
        json?: boolean;
      }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const report = await runtime.providerValidation.validateProviders({
            providerIds: opts.provider ? [opts.provider] : undefined,
            optInLivePaid: false,
            optInLiveLocal: Boolean(opts.liveLocal),
            actorId: "cli-operator",
          });
          if (opts.json) {
            ctx.stdout(`${JSON.stringify(report, null, 2)}\n`);
          } else {
            for (const r of report.results) {
              ctx.stdout(
                `${r.providerId} (${r.locality}) | cred=${r.credentialStatus} | outcome=${r.outcome} | ${r.summary}\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  const intelCmd = program
    .command("intelligence")
    .description("Inspect persistent Model Intelligence profiles, insights, and recommendations");

  intelCmd
    .command("profiles")
    .description("List longitudinal ModelPerformanceProfile summaries")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--provider <id>", "Filter by provider ID")
    .option("--model <id>", "Filter by model ID")
    .option("--json", "Output JSON")
    .action(
      async (opts: {
        workspace?: string;
        config?: string;
        provider?: string;
        model?: string;
        json?: boolean;
      }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const profiles = runtime.modelIntelligence.listPerformanceProfiles({
            providerId: opts.provider,
            modelId: opts.model,
          });
          if (opts.json) {
            ctx.stdout(`${JSON.stringify({ profiles }, null, 2)}\n`);
          } else if (profiles.length === 0) {
            ctx.stdout("No evaluation history recorded yet.\n");
          } else {
            for (const p of profiles) {
              ctx.stdout(
                `${p.providerId}/${p.modelId} [${p.benchmarkVersion}] | n=${p.totalSamples} | score=${p.overallAverageScore} | lat=${p.overallAverageLatencyMs}ms | cost=${p.costStatus} | conf=${p.overallConfidence}\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );

  intelCmd
    .command("insights")
    .description("Analyze and display verifiable model performance & regression insights")
    .option("--workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to synapse config file")
    .option("--refresh", "Re-run insight analysis over evaluation history", false)
    .option("--json", "Output JSON")
    .action(
      async (opts: { workspace?: string; config?: string; refresh?: boolean; json?: boolean }) => {
        const runtime = createStage7Runtime(opts);
        try {
          const insights = opts.refresh
            ? runtime.modelIntelligence.analyzeInsights({ persist: true })
            : runtime.modelIntelligence.listInsights();
          if (opts.json) {
            ctx.stdout(`${JSON.stringify({ insights }, null, 2)}\n`);
          } else if (insights.length === 0) {
            ctx.stdout("No model intelligence insights detected yet.\n");
          } else {
            for (const i of insights) {
              ctx.stdout(
                `[${i.severity}] ${i.kind} | ${i.providerId}/${i.modelId} (${i.category}) | conf=${i.confidence} | ${i.summary}\n`,
              );
            }
          }
          ctx.setExitCode(0);
        } finally {
          await runtime.dispose();
        }
      },
    );
}
