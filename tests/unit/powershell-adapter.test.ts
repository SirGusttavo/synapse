import { describe, expect, it } from "vitest";
import { ShellError } from "../../src/kernel/errors.js";
import type {
  IProcessRunner,
  ProcessRunOptions,
  ProcessRunResult,
} from "../../src/modules/execution-engine/index.js";
import { PowerShellAdapter } from "../../src/modules/shell-manager/index.js";

function createStubRunner(handler: (opts: ProcessRunOptions) => ProcessRunResult): IProcessRunner {
  return {
    async run(opts) {
      return handler(opts);
    },
  };
}

describe("Unit — PowerShellAdapter cross-platform detection and invocation", () => {
  it("probes pwsh.exe/powershell.exe and includes -ExecutionPolicy on Windows", async () => {
    const probed: string[] = [];
    const runner = createStubRunner((opts) => {
      probed.push(opts.executable);
      if (opts.executable === "powershell.exe") {
        return {
          status: "completed",
          exitCode: 0,
          stdout: "5.1.22621\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: 5,
        };
      }
      return {
        status: "failed",
        exitCode: null,
        stdout: "",
        stderr: "ENOENT",
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 2,
        errorMessage: "spawn pwsh.exe ENOENT",
      };
    });

    const adapter = new PowerShellAdapter({
      processRunner: runner,
      preferred: "auto",
      executionPolicy: "Bypass",
      platform: "win32",
    });

    const detected = await adapter.detect();
    expect(probed).toEqual(["pwsh.exe", "powershell.exe"]);
    expect(detected.available).toBe(true);
    expect(detected.executable).toBe("powershell.exe");
    expect(detected.version).toBe("5.1.22621");

    const inv = await adapter.buildInvocation("Write-Output 'hi'");
    expect(inv.executable).toBe("powershell.exe");
    expect(inv.args).toContain("-ExecutionPolicy");
    expect(inv.args).toContain("Bypass");
  });

  it("probes pwsh without .exe and omits Windows-only -ExecutionPolicy on Linux", async () => {
    const probed: string[] = [];
    const runner = createStubRunner((opts) => {
      probed.push(opts.executable);
      return {
        status: "completed",
        exitCode: 0,
        stdout: "7.4.6\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 4,
      };
    });

    const adapter = new PowerShellAdapter({
      processRunner: runner,
      preferred: "auto",
      executionPolicy: "Bypass",
      platform: "linux",
    });

    const detected = await adapter.detect();
    expect(probed).toEqual(["pwsh"]);
    expect(detected.available).toBe(true);
    expect(detected.executable).toBe("pwsh");

    const inv = await adapter.buildInvocation("Write-Output 'linux-ok'");
    expect(inv.executable).toBe("pwsh");
    expect(inv.args).not.toContain("-ExecutionPolicy");
    expect(inv.args).toContain("-Command");
  });

  it("reports available=false and throws ShellError cleanly when executable is absent on Linux", async () => {
    const runner = createStubRunner(() => ({
      status: "failed",
      exitCode: null,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 1,
      errorMessage: "spawn pwsh ENOENT",
    }));

    const adapter = new PowerShellAdapter({
      processRunner: runner,
      preferred: "auto",
      platform: "linux",
    });

    const detected = await adapter.detect();
    expect(detected.available).toBe(false);
    expect(detected.version).toBeNull();
    await expect(adapter.buildInvocation("Write-Output 'fail'")).rejects.toThrow(ShellError);
  });
});
