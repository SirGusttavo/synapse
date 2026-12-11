import crypto from "node:crypto";
import { PolicyDeniedError, ResourceLimitError, ValidationError } from "../../kernel/errors.js";
import type {
  BenchmarkCandidate,
  BenchmarkCategory,
  BenchmarkEvaluationResult,
  BenchmarkExecutionLimits,
  BenchmarkModelScorecard,
  BenchmarkSuiteRunReport,
  CostClassification,
  StructuredValidationReportRecord,
} from "../../kernel/index.js";
import type { AiExecutionEngine } from "../ai-intelligence/index.js";
import { redactText } from "../security/redactor.js";
import { type ExecutableBenchmarkScenario, getBenchmarkScenarios } from "./benchmark-scenarios.js";

export const DEFAULT_BENCHMARK_LIMITS: Readonly<BenchmarkExecutionLimits> = {
  maxDurationMs: 120_000,
  maxTotalTokens: 100_000,
  maxConcurrency: 2,
  maxRepetitions: 1,
  maxRetriesPerScenario: 1,
};

export interface IndependentRubricJudge {
  /** Distinct providerId::modelId key of the judge (MUST differ from the evaluated candidate). */
  judgeKey: string;
  grade: (params: {
    scenario: ExecutableBenchmarkScenario;
    outputText: string;
    candidate: BenchmarkCandidate;
  }) => Promise<BenchmarkEvaluationResult>;
}

export interface RunBenchmarkSuiteInput {
  suiteName?: string;
  candidates: readonly BenchmarkCandidate[];
  scenarios?: readonly ExecutableBenchmarkScenario[];
  categories?: readonly BenchmarkCategory[];
  limits?: Partial<BenchmarkExecutionLimits>;
  environment?: string;
  independentJudge?: IndependentRubricJudge;
  signal?: AbortSignal;
}

function clampLimits(partial?: Partial<BenchmarkExecutionLimits>): BenchmarkExecutionLimits {
  return {
    maxDurationMs: Math.max(
      500,
      Math.min(600_000, partial?.maxDurationMs ?? DEFAULT_BENCHMARK_LIMITS.maxDurationMs),
    ),
    maxTotalTokens: Math.max(
      256,
      Math.min(2_000_000, partial?.maxTotalTokens ?? DEFAULT_BENCHMARK_LIMITS.maxTotalTokens),
    ),
    maxCostUsd: partial?.maxCostUsd !== undefined ? Math.max(0, partial.maxCostUsd) : undefined,
    maxConcurrency: Math.max(
      1,
      Math.min(8, Math.trunc(partial?.maxConcurrency ?? DEFAULT_BENCHMARK_LIMITS.maxConcurrency)),
    ),
    maxRepetitions: Math.max(
      1,
      Math.min(5, Math.trunc(partial?.maxRepetitions ?? DEFAULT_BENCHMARK_LIMITS.maxRepetitions)),
    ),
    maxRetriesPerScenario: Math.max(
      0,
      Math.min(
        3,
        Math.trunc(
          partial?.maxRetriesPerScenario ?? DEFAULT_BENCHMARK_LIMITS.maxRetriesPerScenario,
        ),
      ),
    ),
  };
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[idx] ?? 0);
}

/**
 * Model-agnostic, bounded, deterministic Benchmark & Continuous Validation Engine.
 *
 * Design invariants:
 * - Every candidate model is evaluated on the EXACT SAME ordered scenario set.
 * - No model is allowed to grade its own output (enforces deterministic graders
 *   or an independent judge with a distinct `providerId::modelId` key).
 * - Routes every execution strictly through `AiExecutionEngine` (preserving
 *   `allowPaidProviders`, `ModelRouter`, `ResourceManager`, redaction, and auditing).
 * - Enforces hard time, token, USD cost, concurrency, and repetition caps so
 *   benchmark runs can never consume resources indefinitely.
 */
export class ModelBenchmarkEngine {
  constructor(private readonly executionEngine: AiExecutionEngine) {}

  public async runSuite(input: RunBenchmarkSuiteInput): Promise<BenchmarkSuiteRunReport> {
    if (input.candidates.length === 0) {
      throw new ValidationError(
        "At least one benchmark candidate (providerId, modelId) is required",
      );
    }

    const scenarios =
      input.scenarios && input.scenarios.length > 0
        ? [...input.scenarios]
        : getBenchmarkScenarios({ categories: input.categories });
    if (scenarios.length === 0) {
      throw new ValidationError("No benchmark scenarios matched the requested filter");
    }

    const limits = clampLimits(input.limits);
    const runId = crypto.randomUUID();
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const environment =
      input.environment ?? `${process.platform}/${process.arch}/node-${process.version}`;

    // Anti-self-evaluation invariant: independent judge cannot share candidate identity
    if (input.independentJudge) {
      for (const candidate of input.candidates) {
        const candidateKey = `${candidate.providerId}::${candidate.modelId}`;
        if (input.independentJudge.judgeKey === candidateKey) {
          throw new PolicyDeniedError(
            `Model '${candidateKey}' cannot act as its own benchmark judge (independent evaluation required)`,
            { details: { candidateKey, judgeKey: input.independentJudge.judgeKey } },
          );
        }
      }
    }

    const records: StructuredValidationReportRecord[] = [];
    const scorecards: BenchmarkModelScorecard[] = [];

    let cumulativeTokens = 0;
    let cumulativeKnownCostUsd = 0;
    let limitBreached: string | null = null;

    const checkGlobalLimits = (): string | null => {
      if (limitBreached) return limitBreached;
      if (input.signal?.aborted) return "aborted_by_signal";
      if (Date.now() - startedMs >= limits.maxDurationMs) {
        return `maxDurationMs(${limits.maxDurationMs}) exceeded`;
      }
      if (cumulativeTokens >= limits.maxTotalTokens) {
        return `maxTotalTokens(${limits.maxTotalTokens}) exceeded`;
      }
      if (limits.maxCostUsd !== undefined && cumulativeKnownCostUsd > limits.maxCostUsd) {
        return `maxCostUsd($${limits.maxCostUsd}) exceeded`;
      }
      return null;
    };

    for (const candidate of input.candidates) {
      const candidateRecords: StructuredValidationReportRecord[] = [];
      const latencies: number[] = [];
      const ttfts: number[] = [];
      let totalIn = 0;
      let totalOut = 0;
      let totalTok = 0;
      let knownEstCost = 0;
      let knownActCost = 0;
      let hasUnknownCost = false;
      let hasPaidCost = false;
      let retriesTotal = 0;
      let toolExpected = 0;
      let toolSucceeded = 0;
      let totalContextChars = 0;
      const scenarioOutcomes = new Map<string, boolean[]>();
      const byCategory: BenchmarkModelScorecard["byCategory"] = {};

      // Build work queue: identical scenarios x repetitions for this candidate
      const queue: Array<{ scenario: ExecutableBenchmarkScenario; rep: number }> = [];
      for (const scenario of scenarios) {
        for (let rep = 1; rep <= limits.maxRepetitions; rep += 1) {
          queue.push({ scenario, rep });
        }
      }

      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < queue.length) {
          const breach = checkGlobalLimits();
          if (breach) {
            limitBreached = limitBreached ?? breach;
            return;
          }
          const job = queue[cursor];
          cursor += 1;
          if (!job) return;

          const { scenario, rep } = job;
          const testId = `${scenario.id}#r${rep}`;
          const execStart = Date.now();
          let firstTokenMs: number | null = null;
          let attemptsMade = 0;
          let finalEval: BenchmarkEvaluationResult | null = null;
          let lastError: string | null = null;
          let execInTokens: number | null = null;
          let execOutTokens: number | null = null;
          let execTotalTokens: number | null = null;
          let execEstCost: number | null = null;
          let execActCost: number | null = null;
          let execCostStatus: CostClassification = "UNKNOWN";
          let outcome: StructuredValidationReportRecord["result"] = "FAIL";

          const maxAttempts = 1 + limits.maxRetriesPerScenario;
          let retryPromptSuffix = "";

          for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            const innerBreach = checkGlobalLimits();
            if (innerBreach) {
              limitBreached = limitBreached ?? innerBreach;
              outcome = "SKIPPED";
              lastError = `Skipped: ${innerBreach}`;
              break;
            }
            attemptsMade = attempt;
            if (attempt > 1) retriesTotal += 1;

            const promptText = retryPromptSuffix
              ? `${scenario.prompt}\n\nPrevious attempt failed validation (${retryPromptSuffix}). Fix and respond cleanly.`
              : scenario.prompt;
            totalContextChars += scenario.systemInstruction.length + promptText.length;

            const remainingMs = Math.max(250, limits.maxDurationMs - (Date.now() - startedMs));

            try {
              const execution = await this.executionEngine.execute({
                profile: scenario.profile,
                routingMode: "MANUAL",
                manualProviderId: candidate.providerId,
                manualModelId: candidate.modelId,
                systemInstruction: scenario.systemInstruction,
                prompt: promptText,
                tools: scenario.tools,
                requireToolCalling: scenario.requireToolCalling,
                requireStructuredOutput: scenario.requireStructuredOutput,
                requireStreaming: scenario.requireStreaming,
                timeoutMs: Math.min(30_000, remainingMs),
                budget: {
                  maxTokensPerExecution: Math.max(256, limits.maxTotalTokens - cumulativeTokens),
                  maxCostUsdPerExecution:
                    limits.maxCostUsd !== undefined
                      ? Math.max(0, limits.maxCostUsd - cumulativeKnownCostUsd)
                      : undefined,
                },
                signal: input.signal,
                onChunk: scenario.requireStreaming
                  ? (chunk) => {
                      if (chunk.type === "delta" && firstTokenMs === null) {
                        firstTokenMs = Date.now() - execStart;
                      }
                    }
                  : undefined,
              });

              execInTokens = execution.accounting.inputTokens;
              execOutTokens = execution.accounting.outputTokens;
              execTotalTokens = execution.accounting.totalTokens;
              execEstCost = execution.accounting.estimatedCostUsd;
              execActCost = execution.accounting.actualCostUsd;
              execCostStatus = execution.accounting.costStatus;

              if (execTotalTokens !== null) {
                cumulativeTokens += execTotalTokens;
                totalTok += execTotalTokens;
                totalIn += execInTokens ?? 0;
                totalOut += execOutTokens ?? 0;
              }
              if (execCostStatus === "UNKNOWN" || execActCost === null) {
                hasUnknownCost = true;
              } else {
                if (execCostStatus === "KNOWN") hasPaidCost = true;
                knownActCost += execActCost;
                knownEstCost += execEstCost ?? execActCost;
                cumulativeKnownCostUsd += execActCost;
              }

              const evalRes = scenario.evaluate({
                outputText: execution.response.outputText,
                toolCalls: execution.response.toolCalls,
              });
              finalEval =
                input.independentJudge && !evalRes.passed
                  ? await input.independentJudge.grade({
                      scenario,
                      outputText: execution.response.outputText,
                      candidate,
                    })
                  : evalRes;

              if (finalEval.passed) {
                outcome = "PASS";
                lastError = null;
                break;
              }

              outcome = "FAIL";
              lastError = finalEval.failureReason ?? "Benchmark evaluation failed";
              retryPromptSuffix = lastError;
            } catch (error) {
              const safeErr = redactText(error instanceof Error ? error.message : String(error));
              lastError = safeErr;
              if (error instanceof PolicyDeniedError || error instanceof ResourceLimitError) {
                outcome = "BLOCKED";
                if (error instanceof ResourceLimitError && safeErr.includes("budget")) {
                  limitBreached = limitBreached ?? safeErr;
                }
                break;
              }
              outcome = "FAIL";
            }
          }

          const durationMs = Date.now() - execStart;
          latencies.push(durationMs);
          if (firstTokenMs !== null) ttfts.push(firstTokenMs);

          if (finalEval?.toolCallExpected) {
            toolExpected += 1;
            if (finalEval.toolCallSucceeded) toolSucceeded += 1;
          }

          const passBool = outcome === "PASS";
          const history = scenarioOutcomes.get(scenario.id) ?? [];
          history.push(passBool);
          scenarioOutcomes.set(scenario.id, history);

          const catBucket = byCategory[scenario.category] ?? { runs: 0, passed: 0, accuracy: 0 };
          catBucket.runs += 1;
          if (passBool) catBucket.passed += 1;
          catBucket.accuracy =
            catBucket.runs > 0
              ? Math.round((catBucket.passed / catBucket.runs) * 10_000) / 10_000
              : 0;
          byCategory[scenario.category] = catBucket;

          const rec: StructuredValidationReportRecord = {
            testId,
            suiteTier: "PERFORMANCE",
            category: scenario.category,
            provider: candidate.providerId,
            model: candidate.modelId,
            environment,
            result: outcome,
            durationMs,
            timeToFirstTokenMs: firstTokenMs,
            tokens: {
              input: execInTokens,
              output: execOutTokens,
              total: execTotalTokens,
            },
            cost: {
              status: execCostStatus,
              estimatedUsd: execEstCost,
              actualUsd: execActCost,
            },
            evidence: finalEval?.evidence ?? `attempts=${attemptsMade}, status=${outcome}`,
            failure: lastError,
            severity: scenario.severity,
            recordedAt: new Date().toISOString(),
          };
          candidateRecords.push(rec);
          records.push(rec);
        }
      };

      const workerCount = Math.min(limits.maxConcurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      const totalRuns = candidateRecords.length;
      const passedRuns = candidateRecords.filter((r) => r.result === "PASS").length;
      const failedRuns = totalRuns - passedRuns;

      // Consistency score: fraction of scenarios with identical pass/fail outcome across all repetitions
      let consistentScenarios = 0;
      for (const outcomes of scenarioOutcomes.values()) {
        if (outcomes.length <= 1 || outcomes.every((v) => v === outcomes[0])) {
          consistentScenarios += 1;
        }
      }
      const consistencyScore =
        scenarioOutcomes.size > 0
          ? Math.round((consistentScenarios / scenarioOutcomes.size) * 10_000) / 10_000
          : 1;

      const finalCostStatus: CostClassification = hasUnknownCost
        ? "UNKNOWN"
        : hasPaidCost
          ? "KNOWN"
          : "FREE_LOCAL";
      const actualCostUsd = hasUnknownCost
        ? null
        : Math.round(knownActCost * 1_000_000) / 1_000_000;
      const estimatedCostUsd = hasUnknownCost
        ? null
        : Math.round(knownEstCost * 1_000_000) / 1_000_000;
      const costPerSuccessfulTaskUsd =
        actualCostUsd !== null && passedRuns > 0
          ? Math.round((actualCostUsd / passedRuns) * 1_000_000) / 1_000_000
          : null;

      scorecards.push({
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        totalRuns,
        passedRuns,
        failedRuns,
        successRate: totalRuns > 0 ? Math.round((passedRuns / totalRuns) * 10_000) / 10_000 : 0,
        accuracy: totalRuns > 0 ? Math.round((passedRuns / totalRuns) * 10_000) / 10_000 : 0,
        averageLatencyMs:
          latencies.length > 0
            ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
            : 0,
        p95LatencyMs: percentile95(latencies),
        averageTimeToFirstTokenMs:
          ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
        totalInputTokens: totalIn,
        totalOutputTokens: totalOut,
        totalTokens: totalTok,
        estimatedCostUsd,
        actualCostUsd,
        costStatus: finalCostStatus,
        costPerSuccessfulTaskUsd,
        retryRate: totalRuns > 0 ? Math.round((retriesTotal / totalRuns) * 10_000) / 10_000 : 0,
        failureRate: totalRuns > 0 ? Math.round((failedRuns / totalRuns) * 10_000) / 10_000 : 0,
        consistencyScore,
        toolCallSuccessRate:
          toolExpected > 0 ? Math.round((toolSucceeded / toolExpected) * 10_000) / 10_000 : null,
        totalContextCharsUsed: totalContextChars,
        byCategory,
      });
    }

    const completedAt = new Date().toISOString();
    return {
      runId,
      suiteName: input.suiteName ?? "SYNAPSE Standard Model Benchmark",
      startedAt,
      completedAt,
      durationMs: Date.now() - startedMs,
      environment,
      scenarioIds: scenarios.map((s) => s.id),
      limits,
      limitBreached,
      scorecards,
      records,
    };
  }
}

export function formatValidationReportMarkdown(report: BenchmarkSuiteRunReport): string {
  const lines: string[] = [
    `# ${report.suiteName} — Report (${report.runId.slice(0, 8)})`,
    "",
    `- **Environment:** \`${report.environment}\``,
    `- **Duration:** ${report.durationMs}ms | **Scenarios:** ${report.scenarioIds.length} | **Limit Breached:** ${report.limitBreached ?? "none"}`,
    "",
    "## Model Scorecards",
    "",
    "| Provider / Model | Success | Accuracy | Avg Latency | P95 | Tokens | Cost Status | Cost / Pass | Retry Rate | Consistency |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |",
  ];

  for (const s of report.scorecards) {
    const costPerPass =
      s.costPerSuccessfulTaskUsd !== null ? `$${s.costPerSuccessfulTaskUsd.toFixed(6)}` : "UNKNOWN";
    lines.push(
      `| \`${s.providerId}/${s.modelId}\` | ${(s.successRate * 100).toFixed(1)}% (${s.passedRuns}/${s.totalRuns}) | ${(s.accuracy * 100).toFixed(1)}% | ${s.averageLatencyMs}ms | ${s.p95LatencyMs}ms | ${s.totalTokens} | \`${s.costStatus}\` | ${costPerPass} | ${(s.retryRate * 100).toFixed(1)}% | ${(s.consistencyScore * 100).toFixed(1)}% |`,
    );
  }

  lines.push(
    "",
    "## Structured Test Records",
    "",
    "| Test ID | Category | Provider/Model | Result | Duration | Tokens | Severity | Evidence / Failure |",
    "| --- | --- | --- | --- | ---: | ---: | --- | --- |",
  );
  for (const r of report.records) {
    const note = r.failure ? `FAIL: ${r.failure}` : r.evidence;
    lines.push(
      `| \`${r.testId}\` | ${r.category} | \`${r.provider}/${r.model}\` | **${r.result}** | ${r.durationMs}ms | ${r.tokens.total ?? "n/a"} | ${r.severity} | ${note.replace(/\|/g, "\\|")} |`,
    );
  }

  return lines.join("\n");
}
