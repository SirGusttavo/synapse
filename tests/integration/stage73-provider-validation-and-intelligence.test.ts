import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnthropicProvider,
  MetaProvider,
  OpenAICompatibleProvider,
  OpenAIProvider,
} from "../../src/modules/agent-gateway/index.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-stage73-"));
  tempDirs.push(dir);
  return dir;
}

async function startMockOpenAiServer(): Promise<{
  baseUrl: string;
  requestCount: () => number;
}> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    const url = req.url ?? "/";
    if (req.method === "GET" && url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "muse-spark-1.3", object: "model" },
            { id: "muse-spark-1.3-contributor", object: "model" },
          ],
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        stream?: boolean;
        tools?: unknown[];
        messages?: Array<{ role: string; content: string }>;
      };
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-s73-stream",
            choices: [{ delta: { content: "SYNAPSE_OK" }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-s73-stream",
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-s73-tool",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_ping_1",
                      type: "function",
                      function: { name: "ping", arguments: JSON.stringify({ message: "ok" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
          }),
        );
        return;
      }
      const userMsg = parsed.messages?.find((m) => m.role === "user")?.content ?? "";
      const answer = userMsg.includes("A, B, C, D")
        ? "A, B, C, D"
        : userMsg.includes("allowPaidProviders=false")
          ? "NO — paid providers are blocked when allowPaidProviders=false."
          : "SYNAPSE_OK";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-s73",
          choices: [{ message: { role: "assistant", content: answer }, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requestCount: () => hits,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Stage 7.3 — Real Provider Validation, Model Intelligence History & Stage 8.2 Agent Selection", () => {
  it("enforces fail-closed financial safety gates (allowPaidProviders, optInLivePaid, verifiable budget) and persists compatibility matrix across restarts", async () => {
    const ws = createTempWorkspace();
    const dbPath = path.join(ws, "synapse.db");
    const mock = await startMockOpenAiServer();

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });

    try {
      // Register a loopback mock MetaProvider with a synthetic test key
      const testMeta = new MetaProvider({
        id: "meta",
        baseUrl: mock.baseUrl,
        apiKey: "test-meta-key-not-real",
        allowRemote: false,
      });
      runtime.agentGateway.registerProvider(testMeta);

      // 1. Default allowPaidProviders=false MUST block paid validation with ZERO outbound calls
      const blockedReport = await runtime.providerValidation.validateProviders({
        providerIds: ["meta"],
        optInLivePaid: true,
        maxCostUsd: 0.05,
      });
      expect(blockedReport.results[0]?.outcome).toBe("TEST_NOT_AUTHORIZED");
      expect(mock.requestCount()).toBe(0);

      // 2. Even with allowPaidProviders=true, omitting optInLivePaid MUST block
      runtime.resourceManager.updateLimits({ allowPaidProviders: true });
      const noOptInReport = await runtime.providerValidation.validateProviders({
        providerIds: ["meta"],
        optInLivePaid: false,
        maxCostUsd: 0.05,
      });
      expect(noOptInReport.results[0]?.outcome).toBe("TEST_NOT_AUTHORIZED");
      expect(mock.requestCount()).toBe(0);

      // 3. With allowPaidProviders=true + optInLivePaid=true, unverified pricing MUST fail closed (BUDGET_UNVERIFIABLE)
      const unpricedReport = await runtime.providerValidation.validateProviders({
        providerIds: ["meta"],
        optInLivePaid: true,
        maxCostUsd: 0.05,
        modelOverrides: { meta: "muse-spark-1.3" },
      });
      expect(unpricedReport.results[0]?.outcome).toBe("BUDGET_UNVERIFIABLE");
      expect(unpricedReport.results[0]?.costStatus).toBe("UNKNOWN");
      expect(mock.requestCount()).toBe(0);

      // 4. Verify pricing explicitly + supply budget -> live validation succeeds & verifies streaming, tool calling, cancellation, and accounting
      const sparkEntry = runtime.modelCatalog.getModel("meta", "muse-spark-1.3");
      expect(sparkEntry).toBeDefined();
      runtime.modelCatalog.registerModel({
        ...(sparkEntry as NonNullable<typeof sparkEntry>),
        pricing: {
          currency: "USD",
          inputPerMillionUsd: 1.25,
          outputPerMillionUsd: 4.25,
          source: "test-verified-pricing",
          verifiedAt: new Date().toISOString(),
          verified: true,
        },
      });

      const liveReport = await runtime.providerValidation.validateProviders({
        providerIds: ["meta"],
        optInLivePaid: true,
        maxCostUsd: 0.05,
        maxTokens: 2_000,
        maxRequests: 5,
        modelOverrides: { meta: "muse-spark-1.3" },
      });
      const res = liveReport.results[0];
      expect(res?.outcome).toBe("EXECUTED_SUCCESS");
      expect(res?.locality).toBe("CLOUD");
      expect(res?.compatibilityRecord.authentication).toBe("SUPPORTED");
      expect(res?.compatibilityRecord.generation).toBe("SUPPORTED");
      expect(res?.compatibilityRecord.streaming).toBe("SUPPORTED");
      expect(res?.compatibilityRecord.toolCalling).toBe("SUPPORTED");
      expect(res?.compatibilityRecord.cancellation).toBe("SUPPORTED");
      expect(res?.compatibilityRecord.costStatus).toBe("KNOWN");
      expect(mock.requestCount()).toBeGreaterThanOrEqual(2);

      // Missing credential provider reports MISSING_CREDENTIALS honestly
      const missingOpenAi = await runtime.providerValidation.validateProviders({
        providerIds: ["openai"],
        optInLivePaid: true,
        maxCostUsd: 0.05,
      });
      expect(missingOpenAi.results[0]?.outcome).toBe("MISSING_CREDENTIALS");
      expect(missingOpenAi.results[0]?.compatibilityRecord.authentication).toBe(
        "REQUIRES_CREDENTIALS",
      );
    } finally {
      await runtime.dispose();
    }

    // 5. Reopen fresh runtime against same SQLite DB -> compatibility matrix persists across restart
    const runtime2 = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });
    try {
      const persisted = runtime2.providerValidation.listCompatibilityMatrix({ providerId: "meta" });
      const sparkRow = persisted.find((r) => r.modelId === "muse-spark-1.3");
      expect(sparkRow).toBeDefined();
      expect(sparkRow?.generation).toBe("SUPPORTED");
      expect(sparkRow?.locality).toBe("CLOUD");
    } finally {
      await runtime2.dispose();
    }
  });

  it("persists Model Evaluation History, builds parity profiles & insights, safely informs ModelRouter, selects verified agents, and serves Stage 7.3 Local API routes", async () => {
    const ws = createTempWorkspace();
    const dbPath = path.join(ws, "synapse.db");
    const mock = await startMockOpenAiServer();

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { dbPath, logging: { level: "silent", pretty: false } },
    });

    try {
      // Register two local loopback providers so allowPaidProviders=false stays enforced!
      const localA = new OpenAICompatibleProvider({
        id: "local-alpha",
        displayName: "Local Alpha",
        baseUrl: mock.baseUrl,
      });
      const localB = new OpenAICompatibleProvider({
        id: "local-beta",
        displayName: "Local Beta",
        baseUrl: mock.baseUrl,
      });
      runtime.agentGateway.registerProvider(localA);
      runtime.agentGateway.registerProvider(localB);

      const now = new Date().toISOString();
      for (const [providerId, modelId] of [
        ["local-alpha", "alpha-coder"],
        ["local-beta", "beta-coder"],
      ] as const) {
        runtime.modelCatalog.registerModel({
          id: modelId,
          providerId,
          providerKind: "openai-compatible",
          displayName: modelId,
          family: "local-test",
          qualityTier: "STANDARD",
          speedTier: "FAST",
          privacyClass: "LOCAL_PRIVATE",
          isPaid: false,
          capabilities: {
            supportsToolCalling: true,
            supportsStreaming: true,
            supportsStructuredOutput: true,
            supportsReasoning: true,
            supportsVision: false,
            supportsAudio: false,
            supportsEmbeddings: false,
            contextWindowTokens: 64_000,
            maxOutputTokens: 8_192,
          },
          pricing: {
            currency: "USD",
            inputPerMillionUsd: 0,
            outputPerMillionUsd: 0,
            source: "local-free",
            verifiedAt: now,
            verified: true,
          },
          enabled: true,
          deprecated: false,
          source: "USER_OVERRIDE",
          updatedAt: now,
        });
      }

      // 1. Run benchmark via wired runtime.modelBenchmarkEngine -> auto-persists into ModelIntelligenceService!
      const benchReport = await runtime.modelBenchmarkEngine.runSuite({
        candidates: [{ providerId: "local-alpha", modelId: "alpha-coder" }],
        categories: ["REASONING"],
        limits: { maxConcurrency: 1, maxRepetitions: 1, maxRetriesPerScenario: 0 },
      });
      expect(benchReport.benchmarkVersion).toBeDefined();
      expect(benchReport.datasetVersion).toBeDefined();
      expect(benchReport.scorecards[0]?.passedRuns).toBe(2);
      expect(benchReport.scorecards[0]?.accuracy).toBe(1);
      expect(benchReport.scorecards[0]?.averageTokensPerSecond).not.toBeNull();

      const storedEvals = runtime.modelIntelligence.listEvaluations({
        providerId: "local-alpha",
        modelId: "alpha-coder",
      });
      expect(storedEvals.length).toBe(2);

      // 2. Insufficient samples (2 < 3) MUST NOT trigger adaptive routing yet
      const lowConfRec = runtime.modelRouter.recommendForCategory("REASONING");
      expect(lowConfRec.eligibleForAdaptiveRouting).toBe(false);
      expect(lowConfRec.confidence).toBe("LOW");

      // 3. Seed parity evaluation history for CODING: beta-coder clearly outperforms alpha-coder with >= 4 samples
      const baseTs = Date.now() - 60_000;
      for (let i = 0; i < 4; i += 1) {
        runtime.modelIntelligence.recordEvaluation({
          id: `eval-beta-${i}`,
          runId: "run-parity-1",
          providerId: "local-beta",
          modelId: "beta-coder",
          modelVersion: "v1.0",
          benchmarkVersion: "synapse-bench-v2.0",
          datasetVersion: "synapse-dataset-2026.12.11",
          category: "CODING",
          scenarioId: "coding-ts",
          evaluationMethod: "DETERMINISTIC",
          passed: true,
          score: 0.98,
          latencyMs: 120,
          timeToFirstTokenMs: 25,
          tokensPerSecond: 95,
          inputTokens: 100,
          outputTokens: 60,
          estimatedCostUsd: 0,
          actualCostUsd: 0,
          costStatus: "FREE_LOCAL",
          toolCallExpected: false,
          toolCallSucceeded: null,
          policyCompliant: null,
          structuredOutputValid: null,
          retries: 0,
          timedOut: false,
          confidence: "HIGH",
          environment: "test",
          evidence: "deterministic pass",
          failureInfo: null,
          executedAt: new Date(baseTs + i * 1_000).toISOString(),
        });

        // alpha-coder degrades over time (first 2 pass @ 0.95 / 100ms, next 2 fail @ 0.25 / 450ms + version regression)
        const isLater = i >= 2;
        runtime.modelIntelligence.recordEvaluation({
          id: `eval-alpha-${i}`,
          runId: "run-parity-1",
          providerId: "local-alpha",
          modelId: "alpha-coder",
          modelVersion: isLater ? "v2.0" : "v1.0",
          benchmarkVersion: "synapse-bench-v2.0",
          datasetVersion: "synapse-dataset-2026.12.11",
          category: "CODING",
          scenarioId: "coding-ts",
          evaluationMethod: "DETERMINISTIC",
          passed: !isLater,
          score: isLater ? 0.25 : 0.95,
          latencyMs: isLater ? 450 : 100,
          timeToFirstTokenMs: isLater ? 150 : 20,
          tokensPerSecond: isLater ? 20 : 80,
          inputTokens: 100,
          outputTokens: 60,
          estimatedCostUsd: 0,
          actualCostUsd: 0,
          costStatus: "FREE_LOCAL",
          toolCallExpected: true,
          toolCallSucceeded: !isLater,
          policyCompliant: null,
          structuredOutputValid: null,
          retries: isLater ? 1 : 0,
          timedOut: false,
          confidence: "HIGH",
          environment: "test",
          evidence: isLater ? "failed compilation check" : "passed",
          failureInfo: isLater ? "syntax regression" : null,
          executedAt: new Date(baseTs + i * 1_000).toISOString(),
        });
      }

      // 4. Analyze insights -> must detect QUALITY_DEGRADATION, LATENCY_INCREASE, INSTABILITY, VERSION_REGRESSION, CAPABILITY_CHANGE
      const insights = runtime.modelIntelligence.analyzeInsights({ persist: true });
      const kinds = new Set(insights.map((ins) => ins.kind));
      expect(kinds.has("QUALITY_DEGRADATION")).toBe(true);
      expect(kinds.has("LATENCY_INCREASE")).toBe(true);
      expect(kinds.has("INSTABILITY")).toBe(true);
      expect(kinds.has("VERSION_REGRESSION")).toBe(true);
      expect(kinds.has("CAPABILITY_CHANGE")).toBe(true);

      // 5. ModelRouter safely favors local-beta/beta-coder for CODE_ANALYSIS while STILL enforcing allowPaidProviders=false
      const rec = runtime.modelRouter.recommendForCategory("CODING");
      expect(rec.eligibleForAdaptiveRouting).toBe(true);
      expect(rec.recommendedProviderId).toBe("local-beta");
      expect(rec.recommendedModelId).toBe("beta-coder");

      const routeDecision = runtime.modelRouter.route(
        { mode: "AUTO", profile: "CODE_ANALYSIS" },
        { emitEvent: false },
      );
      expect(routeDecision.selected).toBe(true);
      expect(routeDecision.providerId).toBe("local-beta");
      expect(routeDecision.modelId).toBe("beta-coder");
      expect(routeDecision.reason).toContain("history(CODING:");

      // Security invariant: even with high paid-model scores, PRIVACY_FIRST and allowPaidProviders=false block paid models!
      runtime.modelIntelligence.recordEvaluation({
        id: "paid-high-1",
        runId: "run-paid",
        providerId: "meta",
        modelId: "muse-wonder-1.0",
        modelVersion: "1.0",
        benchmarkVersion: "synapse-bench-v2.0",
        datasetVersion: "synapse-dataset-2026.12.11",
        category: "CODING",
        scenarioId: "coding-ts",
        evaluationMethod: "DETERMINISTIC",
        passed: true,
        score: 1,
        latencyMs: 50,
        timeToFirstTokenMs: 10,
        tokensPerSecond: 120,
        inputTokens: 100,
        outputTokens: 60,
        estimatedCostUsd: null,
        actualCostUsd: null,
        costStatus: "UNKNOWN",
        toolCallExpected: false,
        toolCallSucceeded: null,
        policyCompliant: null,
        structuredOutputValid: null,
        retries: 0,
        timedOut: false,
        confidence: "HIGH",
        environment: "test",
        evidence: "paid mock",
        failureInfo: null,
        executedAt: now,
      });
      const privacyRoute = runtime.modelRouter.route(
        { mode: "PRIVACY_FIRST", profile: "CODE_ANALYSIS" },
        { emitEvent: false },
      );
      expect(privacyRoute.locality).toBe("local");
      expect(privacyRoute.isPaid).toBe(false);

      // 6. Stage 8.2 Foundation: IntelligentAgentSelector respects ActorRegistry permissions & never elevates privileges
      const devSelect = runtime.intelligentAgentSelector.selectAgent({
        requiredRole: "DEVELOPER",
        benchmarkCategory: "CODING",
        preferLowCost: true,
      });
      expect(devSelect.selectedAgentId).toBe("agent-developer");
      expect(devSelect.candidates.find((c) => c.agentId === "agent-developer")?.eligible).toBe(
        true,
      );

      const impossibleScope = runtime.intelligentAgentSelector.selectAgent({
        requiredRole: "DEVELOPER",
        requiredScopes: ["approve:high_risk"],
      });
      expect(impossibleScope.selectedAgentId).toBeNull();
      expect(
        impossibleScope.candidates.find((c) => c.agentId === "agent-developer")
          ?.disqualificationReason,
      ).toContain("missing_verified_scope");

      // 7. Local API Stage 7.3 routes over loopback HTTP
      const api = new LocalApiServer({ runtime, port: 0 });
      const info = await api.start();
      try {
        const headers = {
          authorization: `Bearer ${api.security.sessionToken}`,
          "content-type": "application/json",
        };
        const profRes = await fetch(`${info.url}/api/ai/intelligence/profiles`, { headers });
        expect(profRes.status).toBe(200);
        const profJson = (await profRes.json()) as { profiles: unknown[] };
        expect(profJson.profiles.length).toBeGreaterThanOrEqual(2);

        const insRes = await fetch(`${info.url}/api/ai/intelligence/insights`, { headers });
        expect(insRes.status).toBe(200);
        const insJson = (await insRes.json()) as { insights: unknown[] };
        expect(insJson.insights.length).toBeGreaterThanOrEqual(3);

        const recRes = await fetch(`${info.url}/api/ai/intelligence/recommend`, {
          method: "POST",
          headers,
          body: JSON.stringify({ category: "CODING" }),
        });
        expect(recRes.status).toBe(200);
        const recJson = (await recRes.json()) as {
          recommendation: { recommendedModelId: string };
        };
        expect(recJson.recommendation.recommendedModelId).toBe("beta-coder");

        const selRes = await fetch(`${info.url}/api/ai/agents/select`, {
          method: "POST",
          headers,
          body: JSON.stringify({ requiredRole: "REVIEWER" }),
        });
        expect(selRes.status).toBe(200);
        const selJson = (await selRes.json()) as { assignment: { selectedAgentId: string } };
        expect(selJson.assignment.selectedAgentId).toBe("agent-reviewer");

        const valRes = await fetch(`${info.url}/api/ai/providers/validate`, {
          method: "POST",
          headers,
          body: JSON.stringify({ providerIds: ["local-alpha"], optInLiveLocal: false }),
        });
        expect(valRes.status).toBe(200);
      } finally {
        await api.close();
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("never classifies remote OpenAI-compatible or cloud providers as LOCAL", () => {
    expect(
      () =>
        new OpenAIProvider({
          baseUrl: "http://remote.example.com/v1",
          apiKey: "test-key",
        }),
    ).toThrow(/https/i);
    expect(
      () =>
        new AnthropicProvider({
          baseUrl: "http://remote.example.com",
          apiKey: "test-key",
        }),
    ).toThrow(/https/i);
  });
});
