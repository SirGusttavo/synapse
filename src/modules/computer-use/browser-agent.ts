import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComputerUseError } from "../../kernel/errors.js";

export interface BrowserElementSnapshot {
  tag: string;
  role: string | null;
  label: string;
  selector: string;
  type: string | null;
  disabled: boolean;
  value: string | null;
}

export interface BrowserPageSnapshot {
  url: string;
  title: string;
  text: string;
  links: Array<{ text: string; href: string }>;
  redirectChain?: string[];
}

export interface IBrowserSessionDriver {
  navigate(url: string, timeoutMs?: number): Promise<BrowserPageSnapshot>;
  getCurrentState(): Promise<{ url: string; title: string; readyState: string }>;
  inspectElements(selector?: string, limit?: number): Promise<BrowserElementSnapshot[]>;
  extractContent(): Promise<BrowserPageSnapshot>;
  fill(selector: string, value: string): Promise<{ found: boolean; observedValue: string | null }>;
  click(selector: string): Promise<{ found: boolean; label: string | null; urlAfter: string }>;
  captureScreenshot(outputPath: string): Promise<{ path: string; bytes: number }>;
  close(): Promise<void>;
}

export function detectLocalChromiumBinary(): string | null {
  const candidates = [
    process.env.SYNAPSE_CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((v): v is string => Boolean(v));

  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  return null;
}

/**
 * Native Chromium/Edge browser automation driver over Chrome DevTools Protocol (CDP)
 * using Node.js 26 native WebSocket — zero external Playwright dependency, isolated
 * per-session temporary profile (never persists plaintext cookies), downloads denied by default.
 */
export class CdpBrowserDriver implements IBrowserSessionDriver {
  private readonly proc: ChildProcess;
  private readonly ws: WebSocket;
  private readonly userDataDir: string;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private closed = false;

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const handler = this.pending.get(msg.id);
          if (handler) {
            this.pending.delete(msg.id);
            if (msg.error) {
              handler.reject(new ComputerUseError(`CDP error: ${msg.error.message ?? "unknown"}`));
            } else {
              handler.resolve(msg.result ?? {});
            }
          }
        }
      } catch {
        // ignore malformed CDP frames
      }
    });
  }

  public static async launch(opts?: {
    allowDownloads?: boolean;
    chromePath?: string;
  }): Promise<CdpBrowserDriver> {
    const chromeBin = opts?.chromePath ?? detectLocalChromiumBinary();
    if (!chromeBin) {
      throw new ComputerUseError(
        "No local Chromium/Chrome/Edge browser binary detected for Browser Agent",
      );
    }

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-browser-session-"));
    const needsLinuxContainerNoSandbox =
      process.platform === "linux" &&
      (process.env.CI === "true" ||
        (typeof process.getuid === "function" && process.getuid() === 0));
    const chromeArgs = [
      "--headless=new",
      "--disable-gpu",
      ...(needsLinuxContainerNoSandbox ? ["--no-sandbox"] : []),
      "--disable-extensions",
      "--disable-sync",
      "--no-first-run",
      "--remote-debugging-port=0",
      "--window-size=1280,860",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ];
    const proc = spawn(chromeBin, chromeArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new ComputerUseError("Timed out launching local browser via CDP")),
        15_000,
      );
      let stderrBuf = "";
      const onData = (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m?.[1]) {
          clearTimeout(timer);
          proc.stderr?.off("data", onData);
          resolve(m[1]);
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new ComputerUseError(`Browser exited prematurely (code ${String(code)})`));
      });
    });

    const debugPort = new URL(wsUrl).port;
    const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = (await targetsRes.json()) as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      proc.kill();
      fs.rmSync(userDataDir, { recursive: true, force: true });
      throw new ComputerUseError("Could not locate CDP page target");
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new ComputerUseError("CDP WebSocket open failed")),
        {
          once: true,
        },
      );
    });

    const driver = new CdpBrowserDriver(proc, ws, userDataDir);
    await driver.send("Page.enable");
    await driver.send("Runtime.enable");
    if (!opts?.allowDownloads) {
      await driver.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => undefined);
    }
    return driver;
  }

  private send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new ComputerUseError("Browser session is already closed"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ComputerUseError(`CDP command '${method}' timed out`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const exc = res.exceptionDetails as { text?: string } | undefined;
    if (exc) {
      throw new ComputerUseError(`Page script error: ${exc.text ?? "evaluation failed"}`);
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  }

  public async navigate(url: string, timeoutMs = 15_000): Promise<BrowserPageSnapshot> {
    await this.send("Page.navigate", { url });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.getCurrentState();
      if (state.readyState === "complete" && state.url !== "about:blank") {
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return this.extractContent();
  }

  public async getCurrentState(): Promise<{ url: string; title: string; readyState: string }> {
    return this.evalJs<{ url: string; title: string; readyState: string }>(
      `({ url: location.href, title: document.title || '', readyState: document.readyState })`,
    );
  }

  public async inspectElements(
    selector = "a, button, input, textarea, select",
    limit = 40,
  ): Promise<BrowserElementSnapshot[]> {
    return this.evalJs<BrowserElementSnapshot[]>(
      `(() => {
        const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).slice(0, ${Math.min(limit, 80)});
        return nodes.map((el, idx) => {
          const id = el.id ? '#' + el.id : '';
          const name = el.getAttribute('name') ? '[name="' + el.getAttribute('name') + '"]' : '';
          const tag = el.tagName.toLowerCase();
          const sel = id || (name ? tag + name : tag + ':nth-of-type(' + (idx + 1) + ')');
          const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').trim().slice(0, 100);
          return {
            tag,
            role: el.getAttribute('role'),
            label,
            selector: sel,
            type: el.getAttribute('type'),
            disabled: Boolean(el.disabled),
            value: typeof el.value === 'string' ? el.value.slice(0, 120) : null,
          };
        });
      })()`,
    );
  }

  public async extractContent(): Promise<BrowserPageSnapshot> {
    return this.evalJs<BrowserPageSnapshot>(
      `(() => {
        const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 40).map((a) => ({
          text: (a.textContent || '').trim().slice(0, 120),
          href: a.href,
        }));
        const text = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 16000);
        return { url: location.href, title: document.title || '', text, links };
      })()`,
    );
  }

  public async fill(
    selector: string,
    value: string,
  ): Promise<{ found: boolean; observedValue: string | null }> {
    return this.evalJs<{ found: boolean; observedValue: string | null }>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false, observedValue: null };
        el.focus();
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { found: true, observedValue: typeof el.value === 'string' ? el.value : null };
      })()`,
    );
  }

  public async click(
    selector: string,
  ): Promise<{ found: boolean; label: string | null; urlAfter: string }> {
    const res = await this.evalJs<{ found: boolean; label: string | null }>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false, label: null };
        const label = (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 120);
        el.click();
        return { found: true, label };
      })()`,
    );
    await new Promise((r) => setTimeout(r, 150));
    const state = await this.getCurrentState();
    return { ...res, urlAfter: state.url };
  }

  public async captureScreenshot(outputPath: string): Promise<{ path: string; bytes: number }> {
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    const data = res.data as string | undefined;
    if (!data) {
      throw new ComputerUseError("Browser screenshot returned empty image buffer");
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const buf = Buffer.from(data, "base64");
    fs.writeFileSync(outputPath, buf);
    return { path: outputPath, bytes: buf.length };
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore locked temp profile on Windows
    }
  }
}
