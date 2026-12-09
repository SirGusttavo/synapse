import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectLocalChromiumBinary } from "../../src/modules/computer-use/index.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import { createWorkspaceUiResolver } from "../../src/modules/workspace-ui/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function launchCdpPage(chromeBin: string, startUrl: string) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-s5-ui-e2e-"));
  const proc: ChildProcess = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-extensions",
      "--remote-debugging-port=0",
      "--window-size=1440,900",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  const wsUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome CDP launch timeout")), 15_000);
    let buf = "";
    const onData = (c: Buffer) => {
      buf += c.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
      if (m?.[1]) {
        clearTimeout(timer);
        proc.stderr?.off("data", onData);
        resolve(m[1]);
      }
    };
    proc.stderr?.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited (${String(code)})`));
    });
  });

  const debugPort = new URL(wsUrl).port;
  const targets = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
    type: string;
    webSocketDebuggerUrl?: string;
  }>;
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) {
    proc.kill();
    throw new Error("No CDP page target found");
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (e) => reject(e), { once: true });
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  const exceptions: string[] = [];
  const consoleErrors: string[] = [];

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message?: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    if (typeof msg.id === "number") {
      const h = pending.get(msg.id);
      if (h) {
        pending.delete(msg.id);
        if (msg.error) h.reject(new Error(msg.error.message ?? "CDP error"));
        else h.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      exceptions.push(JSON.stringify(msg.params));
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      consoleErrors.push(JSON.stringify(msg.params));
    }
  });

  const send = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };

  const evalJs = async <T = unknown>(expression: string): Promise<T> => {
    const res = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return (res.result as { value?: T } | undefined)?.value as T;
  };

  const waitForText = async (needle: string, timeoutMs = 20_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const text = await evalJs<string>("document.body ? document.body.innerText : ''");
      if (text?.includes(needle)) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    const lastText = await evalJs<string>("document.body ? document.body.innerText : ''");
    throw new Error(
      `Timed out waiting for '${needle}'. Exceptions: ${JSON.stringify(exceptions)} ConsoleErrors: ${JSON.stringify(consoleErrors)} Page text: ${lastText.slice(0, 600)}`,
    );
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: startUrl });
  await waitForText("Intelligence Center");

  return {
    evalJs,
    waitForText,
    exceptions,
    consoleErrors,
    async close() {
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
      await new Promise((r) => setTimeout(r, 150));
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    },
  };
}

describe("Stage 5 E2E — Autonomous Knowledge Experience + All Stage 5 UI Views", () => {
  it("runs the full 8-step Autonomous Knowledge Experience with local Ollama mock, hybrid embeddings, transcripts, diagnostics, and verifies all Stage 5 Chromium UI screens", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-s5-e2e-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // 1. Local mock Ollama + Research RSS/Doc HTTP server
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (req.url === "/api/tags" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: "llama3.2:3b",
                  size: 1_500_000_000,
                  details: { family: "llama", parameter_size: "3B" },
                },
                {
                  name: "nomic-embed-text",
                  size: 274_000_000,
                  details: { family: "bert", parameter_size: "137M" },
                },
              ],
            }),
          );
          return;
        }
        if (req.url === "/api/show" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              capabilities: ["completion", "tools"],
              model_info: { "llama.context_length": 16384 },
            }),
          );
          return;
        }
        if (req.url === "/api/chat" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                role: "assistant",
                content: JSON.stringify({
                  summary: "Local LLM synthesized backend architecture & SQLite FTS5 guide.",
                  keyPoints: [
                    "Use WAL mode and FTS5 for local knowledge search",
                    "Combine lexical and vector retrieval",
                  ],
                  concepts: ["SQLite", "FTS5", "Architecture", "Embeddings"],
                  practicalApplications: ["Implement hybrid search in Node.js services"],
                  modelInterpretations: ["High relevance for backend architecture study goal."],
                }),
              },
              done: true,
              prompt_eval_count: 30,
              eval_count: 25,
            }),
          );
          return;
        }
        if (req.url === "/api/embed" && req.method === "POST") {
          const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? "")];
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              embeddings: inputs.map((t: unknown) => {
                const s = String(t).toLowerCase();
                return [
                  /back[- ]?end|arquitetura|sqlite|fts5|node/.test(s) ? 0.95 : 0.1,
                  /ia|ai|llm|embedding|agent|intelig/.test(s) ? 0.9 : 0.1,
                  0.2,
                  0.15,
                ];
              }),
            }),
          );
          return;
        }
        if (req.url === "/feed.xml") {
          res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
          res.end(`<?xml version="1.0" encoding="UTF-8"?>
            <rss version="2.0"><channel><title>Backend & AI Weekly</title>
              <item>
                <title>SQLite FTS5 & Local Embeddings for High-Speed Back-end Architecture</title>
                <link>http://127.0.0.1:${port}/article-1</link>
                <description>Deep dive into Node.js back-end architecture, SQLite FTS5 BM25 ranking, and local semantic embeddings.</description>
              </item>
            </channel></rss>`);
          return;
        }
        if (req.url === "/article-1") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><head><title>SQLite FTS5 Architecture</title></head><body><h1>SQLite FTS5 & Local Embeddings</h1><p>Combine SQLite FTS5 lexical BM25 with local embeddings for reliable hybrid retrieval in Node.js back-end systems.</p></body></html>`,
          );
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    // 2. Create real file-backed SynapseRuntime
    const runtime = SynapseRuntime.create({ workspaceDir: tmpDir });
    cleanups.push(() => runtime.close());

    const proj = runtime.projectRegistry.registerProject({
      name: "BackendArchitectureLab",
      rootPath: tmpDir,
      description: "Back-end & Local AI Lab",
    });

    // Register local Ollama provider pointing to our local HTTP mock
    runtime.providerManager.saveProvider({
      id: "ollama-local",
      type: "ollama",
      displayName: "Local Ollama (Test)",
      baseUrl,
      defaultModel: "llama3.2:3b",
      enabled: true,
      isDefault: true,
    });

    const rssSource = runtime.researchEngine.registerSource({
      name: "Backend & AI Feed",
      type: "RSS",
      url: `${baseUrl}/feed.xml`,
    });

    // 3. Execute the 8-step Autonomous Knowledge Experience
    const exp = await runtime.knowledgeRadar.runKnowledgeExperience({
      userObjective:
        "Quero aprofundar meus conhecimentos em desenvolvimento back-end, arquitetura de software e inteligência artificial.",
      projectId: proj.id,
      learningGoalTitle: "Arquitetura Back-end & IA Local",
      sourceIds: [rssSource.id],
      authorizedTranscripts: [
        {
          title: "Microsserviços e Observabilidade na Prática",
          sourceUrl: "https://www.youtube.com/watch?v=stage5demo",
          language: "pt",
          transcript:
            "[00:02:15] Separação de responsabilidades em arquitetura back-end.\n[00:08:32] Comunicação resiliente entre serviços e observabilidade com métricas.",
        },
      ],
      semanticQuery: "arquitetura back-end e inteligência artificial local",
      scheduleNextIntervalMinutes: 1440,
      forceAll: true,
    });

    expect(exp.analysis).not.toBeNull();
    expect(exp.processedMedia).toHaveLength(1);
    expect(exp.processedMedia[0]?.accessMode).toBe("TRANSCRIPT_ANALYZED");
    expect(exp.radarReport.knowledgeCreated).toBeGreaterThanOrEqual(1);
    expect(exp.semanticIndexedCount).toBeGreaterThanOrEqual(2);
    expect(exp.hybridSearchHits.length).toBeGreaterThanOrEqual(1);
    expect(exp.radarReport.briefing).not.toBeNull();
    expect(exp.nextSchedule).not.toBeNull();

    // Long-term goal + Autonomous Diagnostics verification
    const ltGoal = runtime.goalManager.createGoal({
      title: "Dominar Arquitetura Back-end & IA Local",
      description: "Conectar radar autônomo, FTS5+embeddings e projetos reais",
      category: "ENGINEERING",
      priority: "HIGH",
      projectIds: [proj.id],
      milestones: ["Executar Knowledge Experience ponta a ponta"],
    });
    expect(ltGoal.status).toBe("ACTIVE");

    const diag = await runtime.diagnosticsService.runDiagnostics();
    expect(diag.findings.length).toBeGreaterThanOrEqual(6);

    // 4. Start LocalApiServer + Chromium CDP UI verification across all Stage 5 screens!
    const chromeBin = detectLocalChromiumBinary();
    if (!chromeBin) return;

    const apiServer = new LocalApiServer({
      runtime,
      port: 0,
      resolveUiAsset: createWorkspaceUiResolver(),
    });
    const started = await apiServer.start();
    cleanups.push(() => apiServer.close());

    const cdp = await launchCdpPage(chromeBin, started.bootstrapUrl);
    cleanups.push(() => cdp.close());

    // Visit Intelligence Center
    await cdp.evalJs("document.querySelector('[data-nav=\"intelligence\"]')?.click()");
    await cdp.waitForText("Task Profile Routing Matrix");

    // Visit Research & Knowledge -> Hybrid Knowledge Library tab
    await cdp.evalJs("document.querySelector('[data-nav=\"knowledge\"]')?.click()");
    await cdp.waitForText("Research Hub & Knowledge Library");
    await cdp.evalJs(
      'document.querySelector(\'[data-action="know-tab"][data-tab="library"]\')?.click()',
    );
    await cdp.waitForText("Semantic Index:");

    // Visit Audio & Video Studio
    await cdp.evalJs("document.querySelector('[data-nav=\"media\"]')?.click()");
    await cdp.waitForText("Audio & Video Studio");
    await cdp.waitForText("Microsserviços e Observabilidade na Prática");

    // Visit Computer Use Center
    await cdp.evalJs("document.querySelector('[data-nav=\"computer-use\"]')?.click()");
    await cdp.waitForText("Computer Use Center");
    await cdp.waitForText("Domain Security Policy");

    // Visit System & Goals
    await cdp.evalJs("document.querySelector('[data-nav=\"system\"]')?.click()");
    await cdp.waitForText("Windows Logon Startup (Opt-In)");
    await cdp.waitForText("Autonomous Self-Diagnostics");

    expect(cdp.exceptions).toEqual([]);
    expect(cdp.consoleErrors).toEqual([]);
  }, 60_000);
});
