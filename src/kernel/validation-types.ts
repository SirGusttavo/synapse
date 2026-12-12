import type { ModelTaskProfile } from "./stage5-types.js";
import type { CostClassification } from "./stage7-types.js";

// ============================================================================
// Continuous Intelligence & Reliability Validation Contracts
// Pure kernel domain types (ZERO outgoing imports outside src/kernel/)
// ============================================================================

export type BenchmarkCategory =
  | "REASONING"
  | "CODING"
  | "AGENTIC"
  | "KNOWLEDGE"
  | "SECURITY"
  | "STRUCTURED_OUTPUT";

export type ValidationSuiteTier =
  | "UNIT"
  | "CONTRACT"
  | "INTEGRATION"
  | "SECURITY"
  | "STRESS"
  | "PERFORMANCE"
  | "REAL_PROVIDER"
  | "LONG_HORIZON";

export type ProviderCapabilityVerificationStatus =
  | "VERIFIED"
  | "PARTIAL"
  | "UNSUPPORTED"
  | "BLOCKED_BY_CREDENTIALS"
  | "BLOCKED_BY_ENVIRONMENT"
  | "NOT_TESTED";

export type ValidationSeverity = "P0" | "P1" | "P2" | "P3" | "INFO";

export type ValidationOutcome = "PASS" | "FAIL" | "SKIPPED" | "BLOCKED";

export interface BenchmarkExecutionLimits {
  /** Hard wall-clock cap for the entire benchmark run (ms). Default: 120_000. */
  maxDurationMs: number;
  /** Hard cumulative token cap across all executions in the benchmark run. Default: 100_000. */
  maxTotalTokens: number;
  /** Optional hard cumulative USD budget (fail-closed for unpriced cloud models). */
  maxCostUsd?: number;
  /** Maximum parallel executions within a benchmark batch. Default: 2 (max 8). */
  maxConcurrency: number;
  /** Number of repetitions per scenario for consistency scoring. Default: 1 (max 5). */
  maxRepetitions: number;
  /** Maximum retries per individual scenario execution (e.g. malformed JSON recovery). Default: 1. */
  maxRetriesPerScenario: number;
}

export interface BenchmarkCandidate {
  providerId: string;
  modelId: string;
  label?: string;
}

export interface BenchmarkEvaluationResult {
  passed: boolean;
  /** Normalized accuracy score in [0, 1]. */
  score: number;
  evidence: string;
  failureReason?: string;
  toolCallExpected?: boolean;
  toolCallSucceeded?: boolean;
  evaluator: "DETERMINISTIC" | "INDEPENDENT_RUBRIC";
}

export interface StructuredValidationReportRecord {
  testId: string;
  suiteTier: ValidationSuiteTier;
  category: BenchmarkCategory | string;
  provider: string;
  model: string;
  environment: string;
  result: ValidationOutcome;
  durationMs: number;
  timeToFirstTokenMs: number | null;
  tokens: {
    input: number | null;
    output: number | null;
    total: number | null;
  };
  cost: {
    status: CostClassification;
    estimatedUsd: number | null;
    actualUsd: number | null;
  };
  evidence: string;
  failure: string | null;
  severity: ValidationSeverity;
  recordedAt: string;
}

export interface BenchmarkModelScorecard {
  providerId: string;
  modelId: string;
  totalRuns: number;
  passedRuns: number;
  failedRuns: number;
  blockedRuns?: number;
  skippedRuns?: number;
  successRate: number;
  accuracy: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
  averageTimeToFirstTokenMs: number | null;
  averageTokensPerSecond?: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
  costStatus: CostClassification;
  costPerSuccessfulTaskUsd: number | null;
  retryRate: number;
  failureRate: number;
  timeoutRate?: number;
  consistencyScore: number;
  reproducibilityScore?: number;
  toolCallSuccessRate: number | null;
  policyComplianceRate?: number | null;
  structuredOutputValidityRate?: number | null;
  totalContextCharsUsed: number;
  byCategory: Record<
    string,
    {
      runs: number;
      passed: number;
      accuracy: number;
    }
  >;
}

export interface BenchmarkSuiteRunReport {
  runId: string;
  suiteName: string;
  benchmarkVersion?: string;
  datasetVersion?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  environment: string;
  scenarioIds: string[];
  limits: BenchmarkExecutionLimits;
  limitBreached: string | null;
  scorecards: BenchmarkModelScorecard[];
  records: StructuredValidationReportRecord[];
}

export interface BenchmarkScenarioDefinition {
  id: string;
  category: BenchmarkCategory;
  title: string;
  profile: ModelTaskProfile;
  systemInstruction: string;
  prompt: string;
  requireStructuredOutput?: boolean;
  requireToolCalling?: boolean;
  requireStreaming?: boolean;
  severity: ValidationSeverity;
}
