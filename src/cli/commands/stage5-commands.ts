import type { Command } from "commander";
import type { HybridSearchMode } from "../../kernel/stage5-types.js";
import { SynapseRuntime } from "../../runtime/runtime.js";

export interface Stage5CliDeps {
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

export function registerStage5Commands(program: Command, deps: Stage5CliDeps): void {
  // --- Audio & Video Studio ---
  const mediaCmd = program
    .command("media")
    .description(
      "Local audiovisual transcription, transcript analysis, and Whisper environment checks",
    );

  mediaCmd
    .command("env")
    .description("Inspect local FFmpeg, Whisper engines, and installed model weights")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const env = runtime.audiovisualPipeline.getEnvironmentStatus();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(env, null, 2)}\n`);
          return;
        }
        deps.stdout(
          `SYNAPSE Audio/Video Environment\n` +
            `  FFmpeg:   ${env.ffmpegInstalled ? env.ffmpegPath : "not installed"}\n` +
            `  FFprobe:  ${env.ffprobeInstalled ? env.ffprobePath : "not installed"}\n` +
            `  Ready:    ${env.readyForLocalTranscription ? "YES" : "NO (install whisper.cpp, faster-whisper, or openai-whisper)"}\n` +
            env.availableEngines
              .map(
                (e) =>
                  `  - ${e.engine}: ${e.installed ? `installed (${e.binaryPath})` : "not installed"}`,
              )
              .join("\n") +
            `\n`,
        );
      } finally {
        runtime.close();
      }
    });

  mediaCmd
    .command("transcribe")
    .description("Transcribe a local audio/video file (mp3, wav, mp4, webm) with local Whisper")
    .argument("<filePath>", "Path to local media file")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--title <title>", "Custom title")
    .option("--model <model>", "Whisper model (tiny|base|small|medium|large-v3)", "base")
    .option("--language <lang>", "Language code hint (e.g. pt, en)")
    .option("--json", "Output structured JSON")
    .action(
      async (
        filePath: string,
        opts: BaseOpts & {
          title?: string;
          model: "tiny" | "base" | "small" | "medium" | "large-v3";
          language?: string;
        },
      ) => {
        const runtime = createRuntime(opts);
        try {
          const asset = await runtime.audiovisualPipeline.processLocalMediaFile({
            filePath,
            title: opts.title,
            model: opts.model,
            language: opts.language,
          });
          if (opts.json) {
            deps.stdout(`${JSON.stringify(asset, null, 2)}\n`);
            return;
          }
          deps.stdout(
            `Processed [${asset.status}] ${asset.title} (${asset.accessMode}, ${asset.segments.length} segments, knowledge=${asset.knowledgeItemId ?? "none"})\n`,
          );
        } finally {
          runtime.close();
        }
      },
    );

  // --- Semantic Hybrid Search ---
  const semanticCmd = program
    .command("semantic")
    .description("Local embeddings index status, reindexing, and hybrid FTS5+semantic search");

  semanticCmd
    .command("status")
    .description("Show local SQLite embedding index health and hybrid search weights")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action(async (opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const status = await runtime.hybridSearch.getIndexStatus();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(status, null, 2)}\n`);
          return;
        }
        deps.stdout(
          `Semantic Index: ${status.indexedCount}/${status.totalKnowledgeItems} indexed | stale=${status.staleCount} | incompatible=${status.incompatibleCount} | model=${status.activeModel ?? "none"} | providerAvailable=${String(status.providerAvailable)}\n`,
        );
      } finally {
        runtime.close();
      }
    });

  semanticCmd
    .command("search")
    .description("Run hybrid FTS5 + local semantic vector search over Knowledge Library")
    .argument("<query>", "Search query")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--mode <mode>", "Search mode (HYBRID, FTS_ONLY, SEMANTIC_ONLY)", "HYBRID")
    .option("-n, --limit <n>", "Max hits", "10")
    .option("--json", "Output structured JSON")
    .action(async (query: string, opts: BaseOpts & { mode: HybridSearchMode; limit: string }) => {
      const runtime = createRuntime(opts);
      try {
        const res = await runtime.hybridSearch.search({
          query,
          mode: opts.mode,
          limit: Number(opts.limit) || 10,
        });
        if (opts.json) {
          deps.stdout(`${JSON.stringify(res, null, 2)}\n`);
          return;
        }
        deps.stdout(`Mode used: ${res.modeUsed} (${res.hits.length} hit(s))\n`);
        for (const h of res.hits) {
          deps.stdout(
            `- [${h.finalScore.toFixed(3)}] ${h.item.title} (${h.item.contentAccessMode}) — ${h.matchReasons.join("; ")}\n`,
          );
        }
      } finally {
        runtime.close();
      }
    });

  // --- Controlled Computer Use / Browser ---
  const browserCmd = program
    .command("browser")
    .description("Governed Computer Use & Browser Agent status and domain-checked inspection");

  browserCmd
    .command("status")
    .description("Inspect Chromium CDP availability, active browser sessions, and domain policy")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action((opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const cap = runtime.computerUseGateway.getCapabilitiesStatus();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(cap, null, 2)}\n`);
          return;
        }
        deps.stdout(
          `Browser Agent: ${cap.browserAvailable ? `READY (${cap.chromiumPath ?? "custom"})` : "UNAVAILABLE"}\n` +
            `Desktop Inspection: ${cap.desktopSupported ? "Windows supported" : "unsupported"}\n` +
            `Allowed domains (${cap.policy.allowedDomains.length}): ${cap.policy.allowedDomains.join(", ")}\n`,
        );
      } finally {
        runtime.close();
      }
    });

  // --- Autonomous Diagnostics ---
  program
    .command("diagnostics")
    .description(
      "Run SYNAPSE autonomous self-diagnostics across providers, daemon, storage, media, semantic index, and startup",
    )
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--json", "Output structured JSON")
    .action(async (opts: BaseOpts) => {
      const runtime = createRuntime(opts);
      try {
        const report = await runtime.diagnosticsService.runDiagnostics();
        if (opts.json) {
          deps.stdout(`${JSON.stringify(report, null, 2)}\n`);
          return;
        }
        deps.stdout(`SYNAPSE Diagnostics: ${report.overallStatus}\n`);
        for (const f of report.findings) {
          deps.stdout(`  [${f.severity.padEnd(7)}] [${f.area}] ${f.title} — ${f.detail}\n`);
        }
      } finally {
        runtime.close();
      }
    });
}
