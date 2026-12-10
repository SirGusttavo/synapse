import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  IAgentProvider,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import { createWorkspaceUiResolver } from "../../src/modules/workspace-ui/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.SYNAPSE_CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((v): v is string => Boolean(v));

  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  return null;
}

interface CdpSession {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  evalJs: <T = unknown>(expression: string) => Promise<T>;
  waitForText: (needle: string, timeoutMs?: number) => Promise<void>;
  exceptions: string[];
  consoleErrors: string[];
  close: () => Promise<void>;
}

async function launchCdpSession(chromeBin: string, startUrl: string): Promise<CdpSession> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-chrome-e2e-"));
  const proc: ChildProcess = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--remote-debugging-port=0",
      "--window-size=1440,900",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for Chrome DevTools WS")),
      45_000,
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
      reject(new Error(`Chrome exited prematurely with code ${String(code)}: ${stderrBuf}`));
    });
  });

  // Discover page target via HTTP JSON endpoint
  const debugPort = new URL(wsUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = (await targetsRes.json()) as Array<{
    type: string;
    webSocketDebuggerUrl?: string;
  }>;
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    proc.kill();
    throw new Error("Could not find Chrome page target for CDP");
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (ev) => reject(ev), { once: true });
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  const exceptions: string[] = [];
  const consoleErrors: string[] = [];

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message: string };
      method?: string;
      params?: Record<string, unknown>;
    };

    if (typeof msg.id === "number") {
      const handler = pending.get(msg.id);
      if (handler) {
        pending.delete(msg.id);
        if (msg.error) {
          handler.reject(new Error(msg.error.message));
        } else {
          handler.resolve(msg.result ?? {});
        }
      }
      return;
    }

    if (msg.method === "Runtime.exceptionThrown") {
      exceptions.push(JSON.stringify(msg.params));
    } else if (msg.method === "Log.entryAdded") {
      const entry = (msg.params?.entry ?? {}) as { level?: string; text?: string };
      if (entry.level === "error") {
        consoleErrors.push(entry.text ?? JSON.stringify(entry));
      }
    } else if (msg.method === "Runtime.consoleAPICalled") {
      const type = msg.params?.type as string | undefined;
      if (type === "error") {
        consoleErrors.push(JSON.stringify(msg.params?.args ?? []));
      }
    }
  });

  const send = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.navigate", { url: startUrl });

  const evalJs = async <T = unknown>(expression: string): Promise<T> => {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`JS eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    const resultObj = res.result as { value?: T } | undefined;
    return resultObj?.value as T;
  };

  const waitForText = async (needle: string, timeoutMs = 8000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const bodyText = await evalJs<string>("document.body ? document.body.innerText : ''");
      if (bodyText?.includes(needle)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    const last = await evalJs<string>("document.body ? document.body.innerText : ''");
    throw new Error(
      `Timed out waiting for text "${needle}". Exceptions: ${JSON.stringify(exceptions)} | ConsoleErrors: ${JSON.stringify(consoleErrors)} | Last body snippet: ${last.slice(0, 1500)}`,
    );
  };

  const close = async () => {
    try {
      await Promise.race([send("Browser.close"), new Promise((r) => setTimeout(r, 1000))]);
    } catch {
      // ignore
    }
    try {
      ws.close();
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 350));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      // Best-effort temp profile cleanup on Windows
    }
  };

  return { send, evalJs, waitForText, exceptions, consoleErrors, close };
}

class DeterministicLocalProvider implements IAgentProvider {
  public readonly id = "mock-local-e2e";
  public readonly displayName = "Mock Local E2E Provider";
  public readonly metadata = {
    id: "mock-local-e2e",
    displayName: "Mock Local E2E Provider",
    locality: "local" as const,
    costClass: "free" as const,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: false,
      supportsReasoningState: false,
      maxContextTokens: 32_768,
    },
  };
  private turnCount = 0;

  public isConfigured(): boolean {
    return true;
  }

  public async generateInteraction(): Promise<ProviderTurnResponse> {
    this.turnCount += 1;
    const text =
      "Synthetic project analysis complete: architecture verified with zero critical findings.";
    return {
      interactionId: `e2e-turn-${this.turnCount}`,
      status: "completed",
      outputText: text,
      toolCalls: [],
      outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
      usage: { inputTokens: 120, outputTokens: 45, thoughtTokens: 0, totalTokens: 165 },
    };
  }
}

const chromeBin = findChromiumBinary();
const describeBrowser = chromeBin ? describe : describe.skip;

describeBrowser("Operational Workspace UI — Real Browser E2E (Chromium CDP)", () => {
  const tempDirs: string[] = [];
  let server: LocalApiServer | null = null;
  let runtime: SynapseRuntime | null = null;
  let session: CdpSession | null = null;

  afterEach(async () => {
    if (session) {
      await session.close();
      session = null;
    }
    if (server) {
      await server.close();
      server = null;
    }
    if (runtime) {
      runtime.close();
      runtime = null;
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drives the full operational lifecycle across all 8 UI areas with zero console or CSP errors", async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-ui-e2e-ws-"));
    const syntheticProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-ui-e2e-proj-"));
    tempDirs.push(workspaceDir, syntheticProjectDir);

    fs.writeFileSync(
      path.join(syntheticProjectDir, "README.md"),
      "# Synthetic Demo Service\nIsolated test project for Synapse Stage 3 E2E validation.\n",
      "utf8",
    );

    runtime = SynapseRuntime.create({
      workspaceDir,
      overrides: { logging: { level: "silent", pretty: false } },
      agentProvider: new DeterministicLocalProvider(),
    });

    server = new LocalApiServer({
      runtime,
      port: 0,
      resolveUiAsset: createWorkspaceUiResolver(),
    });
    const started = await server.start();

    session = await launchCdpSession(chromeBin as string, started.bootstrapUrl);
    const rt = runtime;
    const waitForCondition = async (
      predicate: () => boolean | Promise<boolean>,
      label: string,
      timeoutMs = 25_000,
      describeState?: () => string | Promise<string>,
    ) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      const extra = describeState ? ` | State: ${await describeState()}` : "";
      throw new Error(`Timed out waiting for condition: ${label}${extra}`);
    };
    const clickSelector = async (selector: string, timeoutMs = 8000) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        const clicked = await session?.evalJs<boolean>(
          `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
        );
        if (clicked) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting to click selector ${selector}`);
    };

    // 1. Onboarding empty state + SSE connection
    await session.waitForText("Welcome to SYNAPSE Operational Workspace");
    await session.waitForText("Local Stream Connected (127.0.0.1)");

    // 2. Navigate to Projects and register a synthetic local project through the UI form
    await clickSelector('[data-nav="projects"]');
    await session.waitForText("Register Project");
    await clickSelector('[data-action="toggle-reg-project"]');
    await session.waitForText("Register Local Project");
    await session.evalJs(`(() => {
      const form = document.getElementById('register-project-form');
      form.querySelector('input[name="name"]').value = 'synthetic-demo';
      form.querySelector('input[name="rootPath"]').value = ${JSON.stringify(syntheticProjectDir)};
      form.querySelector('textarea[name="description"]').value = 'Synthetic project for E2E verification';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await session.waitForText("Project Health & Isolation Policy: synthetic-demo");
    await session.waitForText("VERIFIED");

    // 3. Navigate to Memory Center, add an explicit memory, and export Markdown
    await clickSelector('[data-nav="memory"]');
    await session.waitForText("Memory Center");
    await clickSelector('[data-action="toggle-add-memory"]');
    await session.waitForText("Add Explicit Memory Entry");
    await waitForCondition(() => true, "memory form ready", 500);
    await session.evalJs(`(async () => {
      for (let i = 0; i < 40; i++) {
        const form = document.getElementById('add-memory-form');
        if (form) {
          form.querySelector('select[name="category"]').value = 'USER_INSTRUCTIONS';
          form.querySelector('input[name="sourceRef"]').value = 'ui:operator';
          form.querySelector('input[name="title"]').value = 'Always validate DAG plans before execution';
          form.querySelector('textarea[name="content"]').value = 'All automated works must pass deterministic DAG checks and policy governance.';
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('add-memory-form not found');
    })()`);
    await session.waitForText("Always validate DAG plans before execution");
    await clickSelector('[data-action="export-memory"][data-fmt="markdown"]');
    await session.waitForText("Memory Export Preview");

    // 4. Open Global Command Center: first test grounded status query (creates ZERO works)
    await clickSelector("#open-cmd-btn");
    await session.waitForText("Global Command Center");
    await session.evalJs(`(() => {
      document.getElementById('cmd-prompt-input').value = 'Qual o status do projeto synthetic-demo?';
      document.getElementById('cmd-analyze-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await session.waitForText("GROUNDED STATUS RESPONSE (NO WORK CREATED)");
    expect(runtime.workEngine.listWorks({}).length).toBe(0);

    // 5. Submit actionable objective in Command Center -> Approve & Create Work -> lands in Task Planner
    await session.evalJs(`(() => {
      document.getElementById('cmd-prompt-input').value = 'Analisar o projeto synthetic-demo e gerar resumo técnico';
      document.getElementById('cmd-analyze-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await session.waitForText("Proposed Work Plan");
    await clickSelector("#cmd-approve-commit-btn");
    await session.waitForText("Dependency Graph (DAG)");

    // Verify SVG DAG rendered real task nodes
    const dagNodeCount = await session.evalJs<number>(
      `document.querySelectorAll('.dag-node rect').length`,
    );
    expect(dagNodeCount).toBeGreaterThanOrEqual(2);

    // 6. Inspect Context Inspector tab
    await clickSelector('[data-action="planner-tab"][data-tab="context"]');
    await session.waitForText("Memory Selection Reasons");
    await session.waitForText("Assembled Prompt Context (Redacted)");

    // 7. Execute read-only analysis work from Task Planner UI -> verify direct COMPLETED + Report
    const analysisWorkId = rt.workEngine.listWorks({})[0]?.id as string;
    expect(analysisWorkId).toBeTruthy();

    await clickSelector('[data-action="planner-run"]');
    await waitForCondition(
      () => rt.workEngine.getWorkStatus(analysisWorkId).work.status === "COMPLETED",
      "read-only analysis work reaches COMPLETED",
    );
    await session.waitForText("COMPLETED");
    await clickSelector('[data-action="planner-tab"][data-tab="report"]');
    await session.waitForText("Consolidated Work Report");

    // 7b. Exercise real human-in-the-loop Approval Center gate on a mutating work via Command Center
    await clickSelector("#open-cmd-btn");
    await session.waitForText("Global Command Center");
    await session.evalJs(`(() => {
      document.getElementById('cmd-prompt-input').value = 'Modificar README do projeto synthetic-demo com nota tecnica';
      document.getElementById('cmd-analyze-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await session.waitForText("INTENT: MODIFY_WORKSPACE");
    await session.waitForText("EXPLICIT APPROVAL REQUIRED");
    await clickSelector("#cmd-approve-commit-btn");
    await waitForCondition(() => rt.workEngine.listWorks({}).length === 2, "mutating work created");
    const mutatingWorkId = rt.workEngine.listWorks({}).find((w) => w.id !== analysisWorkId)
      ?.id as string;
    expect(mutatingWorkId).toBeTruthy();

    // Wait for Command Center modal to close and Planner UI to mount the newly created mutating work before clicking Run
    await waitForCondition(
      async () =>
        Boolean(
          await session?.evalJs<boolean>(
            `(() => {
              const modal = document.getElementById('command-modal');
              const sel = document.getElementById('planner-work-select');
              const runBtn = document.querySelector('[data-action="planner-run"]');
              return Boolean(modal && modal.classList.contains('hidden') && sel && sel.value === ${JSON.stringify(mutatingWorkId)} && runBtn);
            })()`,
          ),
        ),
      "Planner UI mounted mutating work with Run button",
      20_000,
    );
    await clickSelector('[data-action="planner-run"]', 15_000);
    await waitForCondition(
      () =>
        rt.workEngine
          .getWorkStatus(mutatingWorkId)
          .tasks.some((t) => t.status === "WAITING_APPROVAL"),
      "mutating task stops in WAITING_APPROVAL",
      25_000,
      async () => {
        const snap = rt.workEngine.getWorkStatus(mutatingWorkId);
        const ui = await session
          ?.evalJs<string>(
            `JSON.stringify({ toasts: document.getElementById('toast-stack')?.innerText, sel: document.getElementById('planner-work-select')?.value, hasRun: Boolean(document.querySelector('[data-action="planner-run"]')) })`,
          )
          .catch(() => "eval-err");
        return JSON.stringify({
          workStatus: snap.work.status,
          tasks: snap.tasks.map((t) => ({
            key: t.planTaskKey,
            status: t.status,
            reqApp: t.requiresApproval,
            err: t.error?.message,
          })),
          pendingApprovals: rt.approvalCenter.listPending().length,
          exceptions: session?.exceptions,
          consoleErrors: session?.consoleErrors,
          ui,
        });
      },
    );
    expect(rt.approvalCenter.listPending().length).toBeGreaterThanOrEqual(1);

    // Approve pending task through Approval Center (Activity & Audit view)
    await clickSelector('[data-nav="activity"]');
    await session.waitForText("Pending Human Approvals");
    await clickSelector('[data-action="decide-approval"][data-decision="APPROVED"]');
    await waitForCondition(
      () => rt.approvalCenter.listPending().length === 0,
      "approval center queue cleared after human approval",
    );

    // Return to Task Planner (work automatically returned to READY after approval) and run to completion
    await clickSelector('[data-nav="planner"]');
    await clickSelector('[data-action="planner-run"], [data-action="planner-resume"]');
    await waitForCondition(
      () => rt.workEngine.getWorkStatus(mutatingWorkId).work.status === "COMPLETED",
      "approved mutating work reaches COMPLETED",
    );

    // 8. Visit Workspace & switch to Kanban Board
    await clickSelector('[data-nav="workspace"]');
    await session.waitForText("Kanban Board");
    await clickSelector('[data-action="set-ws-mode"][data-mode="kanban"]');
    await session.waitForText("DRAFT / PLANNING");
    const kanbanCols = await session.evalJs<number>(
      `document.querySelectorAll('.kanban-col').length`,
    );
    expect(kanbanCols).toBe(5);

    // 9. Visit Activity & Approvals, Providers, and Settings & Vault + Light Mode toggle
    await clickSelector('[data-nav="activity"]');
    await session.waitForText("Pending Human Approvals");
    await session.waitForText("Unified Activity & Audit Feed");

    await clickSelector('[data-nav="providers"]');
    await session.waitForText("AI Providers & Local Models");

    await clickSelector('[data-nav="settings"]');
    await session.waitForText("OS Credential Vault");
    await session.waitForText("LOCALHOST ONLY");

    await clickSelector("#theme-toggle-btn");
    const theme = await session.evalJs<string>(
      `document.documentElement.getAttribute('data-theme')`,
    );
    expect(theme).toBe("light");

    // Assert zero uncaught JS exceptions and zero CSP / console errors
    expect(session.exceptions).toEqual([]);
    expect(session.consoleErrors).toEqual([]);
  }, 45_000);
});
