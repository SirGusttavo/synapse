import fs from "node:fs";
import path from "node:path";
import { ComputerUseError } from "../../kernel/errors.js";
import { type IProcessRunner, NodeProcessRunner } from "../execution-engine/index.js";
import { redactText } from "../security/index.js";

export interface DesktopWindowInfo {
  title: string;
  processName: string;
  processId: number;
  automationId: string | null;
  controlType: string;
}

export interface IDesktopAdapter {
  isSupported(): boolean;
  inspectVisibleWindows(timeoutMs?: number): Promise<DesktopWindowInfo[]>;
  captureScreenshot(
    outputPath: string,
    timeoutMs?: number,
  ): Promise<{ path: string; bytes: number }>;
}

/**
 * Controlled Windows Desktop Inspection & Screenshot Adapter using NodeProcessRunner
 * (sanitized environment, shell: false, bounded stdout/stderr, process-tree timeout kill)
 * and .NET Process/UI metadata.
 */
export class WindowsDesktopAdapter implements IDesktopAdapter {
  private readonly processRunner: IProcessRunner;

  constructor(processRunner?: IProcessRunner) {
    this.processRunner = processRunner ?? new NodeProcessRunner();
  }

  private async runPowerShellScript(
    script: string,
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const bin = process.platform === "win32" ? "powershell.exe" : "pwsh";
    const res = await this.processRunner.run({
      executable: bin,
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      cwd: process.cwd(),
      timeoutMs,
      maxOutputBytes: 262_144,
    });
    if (res.status === "timed_out") {
      throw new ComputerUseError(`Windows Desktop adapter timed out after ${timeoutMs}ms`);
    }
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode ?? 1,
    };
  }

  public isSupported(): boolean {
    return process.platform === "win32";
  }

  public async inspectVisibleWindows(timeoutMs = 10_000): Promise<DesktopWindowInfo[]> {
    if (!this.isSupported()) {
      throw new ComputerUseError("WindowsDesktopAdapter is only supported on Windows");
    }
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$wins = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object -First 30 | ForEach-Object {",
      "  [PSCustomObject]@{ title = $_.MainWindowTitle; processName = $_.ProcessName; processId = $_.Id; automationId = ('hwnd:' + $_.MainWindowHandle); controlType = 'Window' }",
      "}",
      "ConvertTo-Json -InputObject @($wins) -Compress",
    ].join("\n");

    const res = await this.runPowerShellScript(script, timeoutMs);
    if (res.exitCode !== 0) {
      throw new ComputerUseError(
        `Desktop window inspection failed: ${redactText(res.stderr.slice(0, 240))}`,
      );
    }
    const trimmed = res.stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as DesktopWindowInfo | DesktopWindowInfo[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map((w) => ({
      ...w,
      title: redactText(w.title ?? ""),
    }));
  }

  public async captureScreenshot(
    outputPath: string,
    timeoutMs = 10_000,
  ): Promise<{ path: string; bytes: number }> {
    if (!this.isSupported()) {
      throw new ComputerUseError("WindowsDesktopAdapter is only supported on Windows");
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const escapedPath = outputPath.replace(/'/g, "''");
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Windows.Forms",
      "Add-Type -AssemblyName System.Drawing",
      "$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen",
      "$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)",
      "$gfx = [System.Drawing.Graphics]::FromImage($bmp)",
      "$gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)",
      `$bmp.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      "$gfx.Dispose()",
      "$bmp.Dispose()",
    ].join("\n");

    const res = await this.runPowerShellScript(script, timeoutMs);
    if (res.exitCode !== 0 || !fs.existsSync(outputPath)) {
      throw new ComputerUseError(
        `Desktop screenshot capture failed: ${redactText(res.stderr.slice(0, 240))}`,
      );
    }
    return { path: outputPath, bytes: fs.statSync(outputPath).size };
  }
}
