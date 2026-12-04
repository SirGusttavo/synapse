import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ComputerUseError } from "../../kernel/errors.js";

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

function runPowerShellScript(
  script: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const bin = process.platform === "win32" ? "powershell.exe" : "pwsh";
    const child = spawn(bin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new ComputerUseError(`Windows Desktop adapter timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new ComputerUseError(`Desktop adapter spawn failed: ${err.message}`, { cause: err }));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

/**
 * Controlled Windows Desktop Inspection & Screenshot Adapter using .NET Process/UI metadata
 * and System.Drawing (`shell: false`), preferring identifiable UI windows/controls over
 * blind screen coordinates.
 */
export class WindowsDesktopAdapter implements IDesktopAdapter {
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

    const res = await runPowerShellScript(script, timeoutMs);
    if (res.exitCode !== 0) {
      throw new ComputerUseError(`Desktop window inspection failed: ${res.stderr.slice(0, 240)}`);
    }
    const trimmed = res.stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as DesktopWindowInfo | DesktopWindowInfo[];
    return Array.isArray(parsed) ? parsed : [parsed];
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

    const res = await runPowerShellScript(script, timeoutMs);
    if (res.exitCode !== 0 || !fs.existsSync(outputPath)) {
      throw new ComputerUseError(`Desktop screenshot capture failed: ${res.stderr.slice(0, 240)}`);
    }
    return { path: outputPath, bytes: fs.statSync(outputPath).size };
  }
}
