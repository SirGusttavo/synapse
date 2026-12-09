import { spawn } from "node:child_process";
import type { Command } from "commander";
import { LocalApiServer } from "../../modules/local-api/index.js";
import { createWorkspaceUiResolver } from "../../modules/workspace-ui/index.js";
import { SynapseRuntime } from "../../runtime/runtime.js";

export interface UiCommandDeps {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
}

function openBrowserBestEffort(url: string): void {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    }
  } catch {
    // Non-fatal if OS cannot launch browser
  }
}

export function registerUiCommand(program: Command, deps: UiCommandDeps): void {
  program
    .command("ui")
    .description("Launch SYNAPSE Operational Workspace web UI on 127.0.0.1 (local-only)")
    .option("-p, --port <port>", "Local port on 127.0.0.1 (0 for auto)", "3777")
    .option("-w, --workspace <dir>", "Workspace root directory")
    .option("-c, --config <path>", "Path to JSON/JSONC configuration file")
    .option("--no-open", "Do not automatically open the browser")
    .action(async (opts: { port: string; workspace?: string; config?: string; open?: boolean }) => {
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        deps.stderr("Erro: --port deve ser um inteiro entre 0 e 65535.\n");
        deps.setExitCode(2);
        return;
      }

      const runtime = SynapseRuntime.create({
        workspaceDir: opts.workspace,
        configPath: opts.config,
        overrides: { logging: { level: "warn", pretty: false } },
      });

      const server = new LocalApiServer({
        runtime,
        port,
        resolveUiAsset: createWorkspaceUiResolver(),
      });

      const info = await server.start();
      deps.stdout(
        `${[
          "SYNAPSE Operational Workspace",
          `  URL:        ${info.url}`,
          `  Launch URL: ${info.bootstrapUrl} (single-use)`,
          "  Host:       127.0.0.1 (loopback-only)",
          `  Workspace:  ${runtime.config.workspaceDir}`,
          "  Press Ctrl+C to stop.",
        ].join("\n")}\n`,
      );

      if (opts.open !== false) {
        openBrowserBestEffort(info.bootstrapUrl);
      }

      await new Promise<void>((resolve) => {
        let shuttingDown = false;
        const shutdown = async () => {
          if (shuttingDown) return;
          shuttingDown = true;
          process.off("SIGINT", onSig);
          process.off("SIGTERM", onSig);
          try {
            await server.close();
          } finally {
            runtime.close();
            resolve();
          }
        };
        const onSig = () => {
          void shutdown();
        };
        process.on("SIGINT", onSig);
        process.on("SIGTERM", onSig);
      });
    });
}
