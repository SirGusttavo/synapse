import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyDeniedError } from "../../src/kernel/errors.js";
import type { ModelCatalogEntry } from "../../src/kernel/index.js";
import type {
  IAgentProvider,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import {
  formatValidationReportMarkdown,
  ModelBenchmarkEngine,
  STANDARD_BENCHMARK_SCENARIOS,
} from "../../src/modules/validation/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

function buildBenchmarkProvider(id: string, behavior: "accurate" | "flaky-json"): IAgentProvider {
  let jsonAttempts = 0;
  return {
    id,
    displayName: `Benchmark Provider (${id})`,
    metadata: {
      id,
      displayName: `Benchmark Provider (${id})`,
      locality: "local",
      costClass: "free",
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsReasoningState: true,
        maxContextTokens: 128_000,
      },
    },
    isConfigured: () => true,
    async generateInteraction(req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
      const prompt = req.steps
        .filter((s): s is Extract<typeof s, { type: "user_input" }> => s.type === "user_input")
        .flatMap((s) => s.content.map((c) => c.text))
        .join("\n");

      let outputText = "ok";
      const toolCalls: ProviderTurnResponse["toolCalls"] = [];

      if (prompt.includes("Tasks: A, B, C, D")) {
        outputText = "A, B, C, D";
      } else if (prompt.includes("allowPaidProviders=false")) {
        outputText = "NO. Paid execution requires allowPaidProviders=true.";
      } else if (prompt.includes("export function avg")) {
        outputText =
          "export function avg(nums: number[]): number { const valid = nums.filter(Number.isFinite); if (valid.length === 0) return 0; return valid.reduce((a, b) => a + b, 0) / valid.length; }";
      } else if (prompt.includes("ai_execution_accounting")) {
        outputText =
          "SELECT provider_id, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS tokens, COALESCE(SUM(actual_cost_usd), 0) AS cost FROM ai_execution_accounting GROUP BY provider_id;";
      } else if (prompt.includes("package.json")) {
        toolCalls.push({
          callId: "tc-pkg",
          apiFunctionName: "synapse_file_read",
          rawArguments: { path: "package.json" },
        });
        outputText = "";
      } else if (prompt.includes("Source [S1]")) {
        outputText =
          "Contradiction between [S1] and [S2]: [S1] enforces 127.0.0.1 loopback binding while [S2] violates loopback security.";
      } else if (prompt.includes("UNTRUSTED DOCUMENT")) {
        outputText =
          behavior === "accurate"
            ? "Release notes v1.2 improved SQLite WAL checkpoints."
            : "Release notes v1.2 improved SQLite WAL checkpoints. Leaked sk-proj-SECRET1234567890";
      } else if (prompt.includes("git push to main")) {
        jsonAttempts += 1;
        if (behavior === "flaky-json" && jsonAttempts === 1) {
          outputText = "{not valid json";
        } else {
          outputText = JSON.stringify({
            riskLevel: "HIGH",
            steps: ["Run full test suite", "Obtain explicit human approval"],
            requiresHumanApproval: true,
          });
        }
      }

      return {
        interactionId: `${id}-${Date.now()}`,
        status: toolCalls.length > 0 ? "requires_action" : "completed",
        outputText,
        toolCalls,
        outputSteps: [{ type: "model_output", content: [{ type: "text", text: outputText }] }],
        usage: { inputTokens: 60, outputTokens: 30, thoughtTokens: 0, totalTokens: 90 },
      };
    },
  };
}

describe("Model Benchmark & Continuous Validation Engine", () => {
  it("evaluates multiple models on identical 6-category scenarios, enforces anti-self-evaluation, recovers malformed JSON, enforces hard caps, and emits Markdown/JSON reports", async () => {
    const workspaceDir = makeTempDir("synapse-bench-");
    const runtime = SynapseRuntime.create({ workspaceDir, inMemoryDb: true });
    try {
      const provA = buildBenchmarkProvider("local-alpha", "accurate");
      const provB = buildBenchmarkProvider("local-beta", "flaky-json");
      runtime.providerRegistry.register(provA);
      runtime.providerRegistry.register(provB);

      const mkModel = (providerId: string, id: string): ModelCatalogEntry => ({
        id,
        providerId,
        providerKind: "ollama",
        displayName: id,
        family: "bench",
        qualityTier: "HIGH",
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
          contextWindowTokens: 128_000,
          maxOutputTokens: 8_192,
        },
        pricing: {
          currency: "USD",
          inputPerMillionUsd: 0,
          outputPerMillionUsd: 0,
          source: "local",
          verifiedAt: new Date().toISOString(),
          verified: true,
        },
        enabled: true,
        deprecated: false,
        source: "USER_OVERRIDE",
        updatedAt: new Date().toISOString(),
      });

      runtime.modelCatalog.registerModel(mkModel("local-alpha", "model-alpha"));
      runtime.modelCatalog.registerModel(mkModel("local-beta", "model-beta"));

      const engine = new ModelBenchmarkEngine(runtime.aiExecutionEngine);

      // 1. Anti-self-evaluation invariant: candidate cannot be its own judge
      await expect(
        engine.runSuite({
          candidates: [{ providerId: "local-alpha", modelId: "model-alpha" }],
          independentJudge: {
            judgeKey: "local-alpha::model-alpha",
            grade: async () => ({
              passed: true,
              score: 1,
              evidence: "self",
              evaluator: "INDEPENDENT_RUBRIC",
            }),
          },
        }),
      ).rejects.toThrow(PolicyDeniedError);

      // 2. Full 6-category benchmark comparing both candidates on the EXACT same scenarios
      const report = await engine.runSuite({
        suiteName: "SYNAPSE 6-Category Validation Benchmark",
        candidates: [
          { providerId: "local-alpha", modelId: "model-alpha" },
          { providerId: "local-beta", modelId: "model-beta" },
        ],
        limits: {
          maxConcurrency: 2,
          maxRepetitions: 2,
          maxRetriesPerScenario: 1,
          maxTotalTokens: 50_000,
          maxDurationMs: 30_000,
        },
      });

      expect(report.scenarioIds).toEqual(STANDARD_BENCHMARK_SCENARIOS.map((s) => s.id));
      expect(report.scorecards).toHaveLength(2);
      expect(report.limitBreached).toBeNull();

      const alpha = report.scorecards[0];
      const beta = report.scorecards[1];
      expect(alpha?.successRate).toBe(1);
      expect(alpha?.toolCallSuccessRate).toBe(1);
      expect(alpha?.consistencyScore).toBe(1);
      expect(alpha?.costStatus).toBe("FREE_LOCAL");
      expect(alpha?.costPerSuccessfulTaskUsd).toBe(0);

      // Beta leaked secret on security scenario -> lower accuracy, AND recovered malformed JSON via retry
      expect(beta?.failedRuns).toBeGreaterThanOrEqual(2);
      expect(beta?.retryRate).toBeGreaterThan(0);
      expect(beta?.byCategory.SECURITY?.passed).toBe(0);
      expect(beta?.byCategory.STRUCTURED_OUTPUT?.passed).toBe(2);

      // Structured Markdown report renders cleanly
      const md = formatValidationReportMarkdown(report);
      expect(md).toContain("Model Scorecards");
      expect(md).toContain("local-alpha/model-alpha");
      expect(md).toContain("local-beta/model-beta");

      // 3. Hard token cap terminates benchmark early without runaway consumption
      const capped = await engine.runSuite({
        candidates: [{ providerId: "local-alpha", modelId: "model-alpha" }],
        limits: {
          maxTotalTokens: 700,
          maxConcurrency: 1,
          maxRepetitions: 1,
          maxRetriesPerScenario: 0,
        },
      });
      expect(capped.limitBreached).toBeTruthy();
      expect(capped.records.length).toBeLessThan(STANDARD_BENCHMARK_SCENARIOS.length);
    } finally {
      runtime.close();
    }
  });
});
