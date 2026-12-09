import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import { createWorkspaceUiResolver } from "../../src/modules/workspace-ui/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.SYNAPSE_CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter((v): v is string => Boolean(v));
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

const tempDirs: string[] = [];
function createTempDir(prefix = "synapse-radar-e2e-"): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
});

describe("E2E — Autonomous Knowledge Radar (Daemon + Scheduler + Research + Knowledge FTS5 + Learning + Briefing + Restart + UI)", () => {
  it("executes full Autonomous Knowledge Radar end-to-end, survives process restart, and renders across all Stage 4 UI screens", async () => {
    const feedServer = http.createServer((req, res) => {
      if (req.url === "/tech-rss.xml") {
        res.setHeader("Content-Type", "application/rss+xml");
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0"><channel><title>Back-end & Data Engineering</title>
            <item>
              <title>Incremental ETL Pipelines with Python and SQLite FTS5</title>
              <link>https://docs.example.org/etl-sqlite-fts5</link>
              <author>Eng Team</author>
              <pubDate>Thu, 03 Dec 2026 12:00:00 GMT</pubDate>
              <description>Incremental ETL pipelines combine Python validation with SQLite FTS5 indexing and SQL ACID transactions to prevent duplicate ingestion.</description>
            </item>
          </channel></rss>`);
        return;
      }
      if (req.url === "/yt-channel.xml") {
        res.setHeader("Content-Type", "application/atom+xml");
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
            <entry>
              <yt:videoId>radarVid01</yt:videoId>
              <title>SQL Indexing and Data Engineering Foundations</title>
              <link rel="alternate" href="https://www.youtube.com/watch?v=radarVid01" />
              <author><name>Data Systems Lab</name></author>
              <published>2026-12-03T11:00:00Z</published>
              <media:description>Practical guide to SQL indexing, JOINs, and ETL pipelines.</media:description>
            </entry>
          </feed>`);
        return;
      }
      if (req.url === "/captions/radarVid01") {
        res.setHeader("Content-Type", "application/xml");
        res.end(`<transcript>
          <text start="15.0" dur="5.0">In SQL data engineering, proper indexing and ACID transactions are essential for reliable pipelines.</text>
          <text start="48.0" dur="6.0">For example, Python scripts can validate schemas before inserting rows into SQLite or PostgreSQL.</text>
        </transcript>`);
        return;
      }
      res.statusCode = 404;
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
    const feedPort = (feedServer.address() as { port: number }).port;
    const feedBase = `http://127.0.0.1:${feedPort}`;
    const workspaceDir = createTempDir();

    // --- PHASE 1: Setup goal, topic, sources, schedule, start Daemon & tick ---
    const runtime1 = SynapseRuntime.create({
      workspaceDir,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    let scheduleId = "";
    let goalId = "";
    try {
      const topic = runtime1.researchEngine.registerTopic({
        name: "Engenharia de Dados & SQL",
        keywords: ["SQL", "SQLite", "FTS5", "Python", "ETL", "indexing"],
        priority: "HIGH",
      });

      runtime1.researchEngine.registerSource({
        name: "Back-end & Data RSS",
        url: `${feedBase}/tech-rss.xml`,
        type: "RSS",
        category: "data-engineering",
      });
      runtime1.researchEngine.registerSource({
        name: "Data Systems YouTube",
        url: `${feedBase}/yt-channel.xml`,
        type: "YOUTUBE_CHANNEL",
        category: "youtube",
        config: { transcriptUrlTemplate: `${feedBase}/captions/{videoId}` },
      });

      const goal = runtime1.learningEngine.createGoal({
        title: "Engenharia de Dados com SQL e Python",
        description: "Construir pipelines incrementais com SQL, Python e SQLite FTS5.",
        currentLevel: "BEGINNER",
        targetLevel: "ADVANCED",
        weeklyHours: 8,
        topicIds: [topic.id],
      });
      goalId = goal.id;
      runtime1.learningEngine.generateStudyPlan(goal.id);

      const baseNow = new Date("2026-12-03T12:00:00.000Z");
      const sched = runtime1.scheduler.createSchedule(
        {
          name: "Autonomous Knowledge Radar",
          objective: "Discover, analyze transcripts, update study plan and generate Daily Briefing",
          jobKind: "KNOWLEDGE_RADAR",
          scheduleKind: "INTERVAL",
          intervalMinutes: 60,
          autonomyMode: "OBSERVE",
        },
        baseNow,
      );
      scheduleId = sched.id;

      // Start Daemon (acquires single-instance lease) & tick at due timestamp
      await runtime1.daemon.start();
      expect(runtime1.daemon.getStatus().state).toBe("RUNNING");

      const dueTime = new Date("2026-12-03T13:05:00.000Z");
      const runs = await runtime1.daemon.tickOnce(dueTime);
      expect(runs.length).toBe(1);
      expect(runs[0]?.status).toBe("COMPLETED");

      // Verify full pipeline effects in Phase 1
      expect(runtime1.knowledgePipeline.listItems().length).toBe(2);
      const ytItem = runtime1.knowledgePipeline
        .listItems()
        .find((k) => k.canonicalUrl.includes("radarVid01"));
      expect(ytItem?.contentAccessMode).toBe("TRANSCRIPT_ANALYZED");
      expect(runtime1.learningEngine.listExercises({ goalId }).length).toBeGreaterThanOrEqual(1);
      const latestBriefing = runtime1.dailyBriefing.getLatest();
      expect(latestBriefing?.sections.discoveries.length).toBe(2);
      expect(latestBriefing?.sections.knowledge.length).toBe(2);

      // Clean daemon stop & process shutdown simulation
      await runtime1.daemon.stop();
    } finally {
      runtime1.close();
    }

    // --- PHASE 2: Simulated process restart — verify durability + live Chromium UI ---
    const runtime2 = SynapseRuntime.create({
      workspaceDir,
      overrides: { logging: { level: "silent", pretty: false } },
    });
    const server = new LocalApiServer({
      runtime: runtime2,
      port: 0,
      resolveUiAsset: createWorkspaceUiResolver(),
    });

    let chromeProc: ChildProcess | null = null;
    let ws: WebSocket | null = null;
    const chromeProfile = createTempDir("synapse-radar-chrome-");

    try {
      // Durability checks across restart
      expect(runtime2.scheduler.getScheduleOrThrow(scheduleId).lastRunStatus).toBe("COMPLETED");
      expect(runtime2.knowledgePipeline.search("FTS5 SQLite").length).toBeGreaterThanOrEqual(1);
      expect(runtime2.learningEngine.getLatestPlan(goalId)?.modules.length).toBeGreaterThanOrEqual(
        3,
      );
      expect(runtime2.dailyBriefing.getLatest()?.title).toContain("SYNAPSE — DAILY BRIEFING");
      expect(runtime2.notificationCenter.list().length).toBeGreaterThanOrEqual(2);

      // No duplicate run on restart tick before next interval
      const restartedRuns = await runtime2.scheduler.tick(new Date("2026-12-03T13:10:00.000Z"));
      expect(restartedRuns.length).toBe(0);

      // Real Browser UI verification across all 4 new Stage 4 areas
      const chromeBin = findChromiumBinary();
      if (chromeBin) {
        const started = await server.start();
        chromeProc = spawn(
          chromeBin,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--remote-debugging-port=0",
            "--window-size=1440,900",
            `--user-data-dir=${chromeProfile}`,
            "about:blank",
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        const wsUrl = await new Promise<string>((resolve, reject) => {
          let buf = "";
          const onData = (c: Buffer) => {
            buf += c.toString("utf8");
            const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
            if (m?.[1]) {
              chromeProc?.stderr?.off("data", onData);
              resolve(m[1]);
            }
          };
          chromeProc?.stderr?.on("data", onData);
          setTimeout(() => reject(new Error("Chrome CDP timeout")), 15_000);
        });
        const debugPort = new URL(wsUrl).port;
        const targets = (await (
          await fetch(`http://127.0.0.1:${debugPort}/json/list`)
        ).json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        ws = new WebSocket(page?.webSocketDebuggerUrl as string);
        await new Promise<void>((res) => ws?.addEventListener("open", () => res(), { once: true }));

        let idSeq = 1;
        const pend = new Map<number, (v: Record<string, unknown>) => void>();
        const exceptions: string[] = [];
        const consoleErrors: string[] = [];
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            result?: Record<string, unknown>;
            method?: string;
            params?: Record<string, unknown>;
          };
          if (typeof msg.id === "number" && pend.has(msg.id)) {
            pend.get(msg.id)?.(msg.result ?? {});
            pend.delete(msg.id);
          } else if (msg.method === "Runtime.exceptionThrown") {
            exceptions.push(JSON.stringify(msg.params));
          } else if (msg.method === "Log.entryAdded") {
            const entry = (msg.params?.entry ?? {}) as { level?: string; text?: string };
            if (entry.level === "error") consoleErrors.push(entry.text ?? "");
          }
        });
        const send = (method: string, params: Record<string, unknown> = {}) => {
          const id = idSeq++;
          return new Promise<Record<string, unknown>>((resolve) => {
            pend.set(id, resolve);
            ws?.send(JSON.stringify({ id, method, params }));
          });
        };
        const evalJs = async <T = unknown>(expression: string): Promise<T> => {
          const r = await send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
          });
          return (r.result as { value?: T } | undefined)?.value as T;
        };
        const waitForText = async (needle: string, timeoutMs = 8000) => {
          const t0 = Date.now();
          while (Date.now() - t0 < timeoutMs) {
            const txt = await evalJs<string>("document.body ? document.body.innerText : ''");
            if (txt?.includes(needle)) return;
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error(`Timeout waiting for UI text "${needle}"`);
        };
        const clickSel = async (selector: string) => {
          const t0 = Date.now();
          while (Date.now() - t0 < 8000) {
            const ok = await evalJs<boolean>(
              `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
            );
            if (ok) return;
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error(`Timeout clicking selector ${selector}`);
        };

        await send("Page.enable");
        await send("Runtime.enable");
        await send("Log.enable");
        await send("Page.navigate", { url: started.bootstrapUrl });
        await waitForText("Local Stream Connected (127.0.0.1)");

        // 1. Autonomy & Ops -> Automations -> Resource Monitor
        await clickSel('[data-nav="autonomy"]');
        await waitForText("Daemon & Autonomy Control");
        await clickSel('[data-action="autonomy-tab"][data-tab="automations"]');
        await waitForText("Autonomous Knowledge Radar");
        await clickSel('[data-action="autonomy-tab"][data-tab="resources"]');
        await waitForText("Resource Limits & Guardrails");

        // 2. Research & Knowledge -> Knowledge Library FTS5 search
        await clickSel('[data-nav="knowledge"]');
        await waitForText("Data Systems YouTube");
        await waitForText("TRANSCRIPT_ANALYZED");
        await clickSel('[data-action="know-tab"][data-tab="library"]');
        await waitForText("Incremental ETL Pipelines with Python and SQLite FTS5");

        // 3. Learning Center -> Study Plan + Exercises
        await clickSel('[data-nav="learning"]');
        await waitForText("Engenharia de Dados com SQL e Python");
        await waitForText("Evaluate Answer");

        // 4. Daily Briefing & Notification Center
        await clickSel('[data-nav="briefing"]');
        await waitForText("SYNAPSE — DAILY BRIEFING");
        await waitForText("Notification Center");

        expect(exceptions).toEqual([]);
        expect(consoleErrors).toEqual([]);
        await Promise.race([send("Browser.close"), new Promise((r) => setTimeout(r, 800))]);
      }
    } finally {
      ws?.close();
      chromeProc?.kill();
      await server.close();
      runtime2.close();
      await new Promise<void>((resolve) => feedServer.close(() => resolve()));
    }
  }, 45_000);
});
