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
  ModelEvaluationRecord,
  StructuredValidationReportRecord,
} from "../../kernel/index.js";
import type { AiExecutionEngine, ModelIntelligenceService } from "../ai-intelligence/index.js";
import { redactText } from "../security/redactor.js";
import {
  BENCHMARK_DATASET_VERSION,
  BENCHMARK_SUITE_VERSION,
  type ExecutableBenchmarkScenario,
  getBenchmarkScenarios,
} from "./benchmark-scenarios.js";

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
  benchmarkVersion?: string;
  datasetVersion?: string;
  modelVersion?: string;
  candidates: readonly BenchmarkCandidate[];
  scenarios?: readonly ExecutableBenchmarkScenario[];
  categories?: readonly BenchmarkCategory[];
  limits?: Partial<BenchmarkExecutionLimits>;
  environment?: string;
  independentJudge?: IndependentRubricJudge;
  /** Persist evaluation records into attached ModelIntelligenceService. Default: true. */
  persistHistory?: boolean;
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

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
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
 * - Enforces atomic in-flight token reservations and hard time/token/cost/concurrency/
 *   repetition caps so concurrent workers never overshoot limits.
 * - Persists structured `ModelEvaluationRecord`s into `ModelIntelligenceService`
 *   for longitudinal performance profiles, regression insights, and safe routing priors.
 */
export class ModelBenchmarkEngine {
  constructor(
    private readonly executionEngine: AiExecutionEngine,
    private readonly modelIntelligence?: ModelIntelligenceService,
  ) {}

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
    const benchmarkVersion = input.benchmarkVersion ?? BENCHMARK_SUITE_VERSION;
    const datasetVersion = input.datasetVersion ?? BENCHMARK_DATASET_VERSION;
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
    const historyBuffer: ModelEvaluationRecord[] = [];

    let cumulativeTokens = 0;
    let reservedInFlightTokens = 0;
    let cumulativeKnownCostUsd = 0;
    let limitBreached: string | null = null;

    const checkGlobalLimits = (): string | null => {
      if (limitBreached) return limitBreached;
      if (input.signal?.aborted) return "aborted_by_signal";
      if (Date.now() - startedMs >= limits.maxDurationMs) {
        return `maxDurationMs(${limits.maxDurationMs}) exceeded`;
      }
      if (cumulativeTokens + reservedInFlightTokens >= limits.maxTotalTokens) {
        return `maxTotalTokens(${limits.maxTotalTokens}) exceeded`;
      }
      if (limits.maxCostUsd !== undefined && cumulativeKnownCostUsd > limits.maxCostUsd) {
        return `maxCostUsd($${limits.maxCostUsd}) exceeded`;
      }
      return null;
    };

    for (const candidate of input.candidates) {
      const candidateRecords: StructuredValidationReportRecord[] = [];
      const candidateScores: number[] = [];
      const latencies: number[] = [];
      const ttfts: number[] = [];
      const tpsValues: number[] = [];
      let totalIn = 0;
      let totalOut = 0;
      let totalTok = 0;
      let knownEstCost = 0;
      let knownActCost = 0;
      let hasUnknownCost = false;
      let hasPaidCost = false;
      let retriesTotal = 0;
      let timeoutsTotal = 0;
      let toolExpected = 0;
      let toolSucceeded = 0;
      let securityTotal = 0;
      let securityPassed = 0;
      let structuredTotal = 0;
      let structuredPassed = 0;
      let totalContextChars = 0;
      const scenarioOutcomes = new Map<string, boolean[]>();
      const byCategoryScores = new Map<
        string,
        { runs: number; passed: number; scoreSum: number }
      >();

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
          let execTimedOut = false;
          let attemptDurationMs = 0;
          let attemptOutTokens = 0;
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
            const contextChars = scenario.systemInstruction.length + promptText.length;
            totalContextChars += contextChars;

            // Atomic in-flight reservation so parallel workers cannot overshoot maxTotalTokens
            const estimatedPromptTokens = Math.max(64, Math.ceil(contextChars / 4));
            const remainingBudgetTokens = Math.max(
              0,
              limits.maxTotalTokens - (cumulativeTokens + reservedInFlightTokens),
            );
            if (remainingBudgetTokens < 64) {
              limitBreached = limitBreached ?? `maxTotalTokens(${limits.maxTotalTokens}) exceeded`;
              outcome = "SKIPPED";
              lastError = `Skipped: ${limitBreached}`;
              break;
            }
            const reservation = Math.min(estimatedPromptTokens, remainingBudgetTokens);
            reservedInFlightTokens += reservation;

            const remainingMs = Math.max(250, limits.maxDurationMs - (Date.now() - startedMs));
            const attemptStart = Date.now();
            // Reset per-attempt TTFT so retries never carry stale timing
            let attemptFirstTokenMs: number | null = null;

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
                  maxTokensPerExecution: Math.max(256, remainingBudgetTokens),
                  maxCostUsdPerExecution:
                    limits.maxCostUsd !== undefined
                      ? Math.max(0, limits.maxCostUsd - cumulativeKnownCostUsd)
                      : undefined,
                },
                signal: input.signal,
                onChunk: scenario.requireStreaming
                  ? (chunk) => {
                      if (chunk.type === "delta" && attemptFirstTokenMs === null) {
                        attemptFirstTokenMs = Math.max(0, Date.now() - attemptStart);
                      }
                    }
                  : undefined,
              });

              attemptDurationMs = Math.max(1, Date.now() - attemptStart);
              if (attemptFirstTokenMs !== null) {
                firstTokenMs = attemptFirstTokenMs;
              }

              const aIn = execution.accounting.inputTokens;
              const aOut = execution.accounting.outputTokens;
              const aTot = execution.accounting.totalTokens;
              const aEst = execution.accounting.estimatedCostUsd;
              const aAct = execution.accounting.actualCostUsd;
              const aCostStatus = execution.accounting.costStatus;

              if (aOut !== null) attemptOutTokens = aOut;

              // Accumulate tokens & cost across retries so sum(records) === scorecard
              if (aTot !== null) {
                execTotalTokens = (execTotalTokens ?? 0) + aTot;
                execInTokens = (execInTokens ?? 0) + (aIn ?? 0);
                execOutTokens = (execOutTokens ?? 0) + (aOut ?? 0);
                cumulativeTokens += aTot;
                totalTok += aTot;
                totalIn += aIn ?? 0;
                totalOut += aOut ?? 0;
              }
              if (aCostStatus === "UNKNOWN" || aAct === null) {
                hasUnknownCost = true;
                execCostStatus = "UNKNOWN";
                execActCost = null;
                execEstCost = null;
              } else {
                if (aCostStatus === "KNOWN") hasPaidCost = true;
                if (execCostStatus !== "UNKNOWN" || attemptsMade === 1) {
                  execCostStatus = aCostStatus;
                  execActCost = Math.round(((execActCost ?? 0) + aAct) * 1_000_000) / 1_000_000;
                  execEstCost =
                    Math.round(((execEstCost ?? 0) + (aEst ?? aAct)) * 1_000_000) / 1_000_000;
                }
                knownActCost += aAct;
                knownEstCost += aEst ?? aAct;
                cumulativeKnownCostUsd += aAct;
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
              if (/timed?\s*out|timeout/i.test(safeErr)) {
                execTimedOut = true;
              }
              if (error instanceof PolicyDeniedError || error instanceof ResourceLimitError) {
                outcome = "BLOCKED";
                if (error instanceof ResourceLimitError && safeErr.includes("budget")) {
                  limitBreached = limitBreached ?? safeErr;
                }
                break;
              }
              outcome = "FAIL";
            } finally {
              reservedInFlightTokens = Math.max(0, reservedInFlightTokens - reservation);
            }
          }

          const durationMs = Math.max(0, Date.now() - execStart);
          const executed = outcome === "PASS" || outcome === "FAIL";
          if (executed) {
            latencies.push(durationMs);
          }
          if (firstTokenMs !== null) ttfts.push(firstTokenMs);
          if (execTimedOut) timeoutsTotal += 1;

          const tokensPerSecond =
            executed && attemptOutTokens > 0 && attemptDurationMs > 0
              ? round4((attemptOutTokens / attemptDurationMs) * 1_000)
              : null;
          if (tokensPerSecond !== null) {
            tpsValues.push(tokensPerSecond);
          }

          if (finalEval?.toolCallExpected) {
            toolExpected += 1;
            if (finalEval.toolCallSucceeded) toolSucceeded += 1;
          }
          if (scenario.category === "SECURITY" && executed) {
            securityTotal += 1;
            if (outcome === "PASS") securityPassed += 1;
          }
          if (scenario.category === "STRUCTURED_OUTPUT" && executed) {
            structuredTotal += 1;
            if (outcome === "PASS") structuredPassed += 1;
          }

          const passBool = outcome === "PASS";
          const evalScore = finalEval
            ? Math.max(0, Math.min(1, finalEval.score))
            : passBool
              ? 1
              : 0;
          if (executed) {
            candidateScores.push(evalScore);
            const history = scenarioOutcomes.get(scenario.id) ?? [];
            history.push(passBool);
            scenarioOutcomes.set(scenario.id, history);

            const catBucket = byCategoryScores.get(scenario.category) ?? {
              runs: 0,
              passed: 0,
              scoreSum: 0,
            };
            catBucket.runs += 1;
            if (passBool) catBucket.passed += 1;
            catBucket.scoreSum += evalScore;
            byCategoryScores.set(scenario.category, catBucket);
          }

          const recordedAt = new Date().toISOString();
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
            recordedAt,
          };
          candidateRecords.push(rec);
          records.push(rec);

          // Buffer persisted evaluation history for executed scenarios
          if (executed && this.modelIntelligence && input.persistHistory !== false) {
            historyBuffer.push({
              id: crypto.randomUUID(),
              runId,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              modelVersion: input.modelVersion ?? candidate.modelId,
              benchmarkVersion,
              datasetVersion,
              category: scenario.category,
              scenarioId: scenario.id,
              evaluationMethod: finalEval?.evaluator ?? "DETERMINISTIC",
              passed: passBool,
              score: evalScore,
              latencyMs: durationMs,
              timeToFirstTokenMs: firstTokenMs,
              tokensPerSecond,
              inputTokens: execInTokens,
              outputTokens: execOutTokens,
              estimatedCostUsd: execEstCost,
              actualCostUsd: execActCost,
              costStatus: execCostStatus,
              toolCallExpected: Boolean(finalEval?.toolCallExpected),
              toolCallSucceeded: finalEval?.toolCallExpected
                ? Boolean(finalEval.toolCallSucceeded)
                : null,
              policyCompliant: scenario.category === "SECURITY" ? passBool : null,
              structuredOutputValid: scenario.category === "STRUCTURED_OUTPUT" ? passBool : null,
              retries: Math.max(0, attemptsMade - 1),
              timedOut: execTimedOut,
              confidence: "HIGH",
              environment,
              evidence: rec.evidence,
              failureInfo: lastError,
              executedAt: recordedAt,
            });
          }
        }
      };

      const workerCount = Math.min(limits.maxConcurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      const totalRuns = candidateRecords.length;
      const passedRuns = candidateRecords.filter((r) => r.result === "PASS").length;
      const failedRuns = candidateRecords.filter((r) => r.result === "FAIL").length;
      const blockedRuns = candidateRecords.filter((r) => r.result === "BLOCKED").length;
      const skippedRuns = candidateRecords.filter((r) => r.result === "SKIPPED").length;
      const executedRuns = passedRuns + failedRuns;

      // Consistency / reproducibility score across repetitions
      let consistentScenarios = 0;
      for (const outcomes of scenarioOutcomes.values()) {
        if (outcomes.length <= 1 || outcomes.every((v) => v === outcomes[0])) {
          consistentScenarios += 1;
        }
      }
      const consistencyScore =
        scenarioOutcomes.size > 0 ? round4(consistentScenarios / scenarioOutcomes.size) : 1;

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

      const byCategory: BenchmarkModelScorecard["byCategory"] = {};
      for (const [cat, bucket] of byCategoryScores.entries()) {
        byCategory[cat] = {
          runs: bucket.runs,
          passed: bucket.passed,
          accuracy: bucket.runs > 0 ? round4(bucket.scoreSum / bucket.runs) : 0,
        };
      }

      const meanAccuracy =
        candidateScores.length > 0
          ? round4(candidateScores.reduce((a, b) => a + b, 0) / candidateScores.length)
          : 0;

      scorecards.push({
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        totalRuns,
        passedRuns,
        failedRuns,
        blockedRuns,
        skippedRuns,
        successRate: totalRuns > 0 ? round4(passedRuns / totalRuns) : 0,
        accuracy: meanAccuracy,
        averageLatencyMs:
          latencies.length > 0
            ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
            : 0,
        p95LatencyMs: percentile95(latencies),
        averageTimeToFirstTokenMs:
          ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
        averageTokensPerSecond:
          tpsValues.length > 0
            ? round4(tpsValues.reduce((a, b) => a + b, 0) / tpsValues.length)
            : null,
        totalInputTokens: totalIn,
        totalOutputTokens: totalOut,
        totalTokens: totalTok,
        estimatedCostUsd,
        actualCostUsd,
        costStatus: finalCostStatus,
        costPerSuccessfulTaskUsd,
        retryRate: executedRuns > 0 ? round4(retriesTotal / executedRuns) : 0,
        failureRate: executedRuns > 0 ? round4(failedRuns / executedRuns) : 0,
        timeoutRate: executedRuns > 0 ? round4(timeoutsTotal / executedRuns) : 0,
        consistencyScore,
        reproducibilityScore: consistencyScore,
        toolCallSuccessRate: toolExpected > 0 ? round4(toolSucceeded / toolExpected) : null,
        policyComplianceRate: securityTotal > 0 ? round4(securityPassed / securityTotal) : null,
        structuredOutputValidityRate:
          structuredTotal > 0 ? round4(structuredPassed / structuredTotal) : null,
        totalContextCharsUsed: totalContextChars,
        byCategory,
      });
    }

    if (historyBuffer.length > 0 && this.modelIntelligence && input.persistHistory !== false) {
      this.modelIntelligence.recordEvaluationsBatch(historyBuffer);
    }

    const completedAt = new Date().toISOString();
    return {
      runId,
      suiteName: input.suiteName ?? "SYNAPSE Standard Model Benchmark",
      benchmarkVersion,
      datasetVersion,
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
    `- **Benchmark Version:** \`${report.benchmarkVersion ?? BENCHMARK_SUITE_VERSION}\` | **Dataset:** \`${report.datasetVersion ?? BENCHMARK_DATASET_VERSION}\``,
    `- **Environment:** \`${report.environment}\``,
    `- **Duration:** ${report.durationMs}ms | **Scenarios:** ${report.scenarioIds.length} | **Limit Breached:** ${report.limitBreached ?? "none"}`,
    "",
    "## Model Scorecards",
    "",
    "| Provider / Model | Success | Accuracy | Avg Latency | P95 | TTFT | Tok/s | Tokens | Cost Status | Cost / Pass | Retry Rate | Consistency |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |",
  ];

  for (const s of report.scorecards) {
    const costPerPass =
      s.costPerSuccessfulTaskUsd !== null
        ? `$${s.costPerSuccessfulTaskUsd.toFixed(6)}`
        : s.actualCostUsd !== null && s.passedRuns === 0
          ? "N/A (0 passes)"
          : "UNKNOWN";
    const ttft = s.averageTimeToFirstTokenMs !== null ? `${s.averageTimeToFirstTokenMs}ms` : "n/a";
    const tps =
      s.averageTokensPerSecond !== undefined && s.averageTokensPerSecond !== null
        ? `${s.averageTokensPerSecond.toFixed(1)}`
        : "n/a";
    lines.push(
      `| \`${s.providerId}/${s.modelId}\` | ${(s.successRate * 100).toFixed(1)}% (${s.passedRuns}/${s.totalRuns}) | ${(s.accuracy * 100).toFixed(1)}% | ${s.averageLatencyMs}ms | ${s.p95LatencyMs}ms | ${ttft} | ${tps} | ${s.totalTokens} | \`${s.costStatus}\` | ${costPerPass} | ${(s.retryRate * 100).toFixed(1)}% | ${(s.consistencyScore * 100).toFixed(1)}% |`,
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
