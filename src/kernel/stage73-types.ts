import type { AgentRole, CostClassification, ProviderKind, RoutingMode } from "./stage7-types.js";
import type { BenchmarkCategory } from "./validation-types.js";

// ============================================================================
// Stage 7.3 — Real Provider Validation, Model Intelligence History &
//             Stage 8 Intelligent Agent Assignment Foundation
// Pure kernel contracts (ZERO outgoing imports outside src/kernel/)
// ============================================================================

export type ProviderCapabilitySupportState =
  | "SUPPORTED"
  | "UNSUPPORTED"
  | "NOT_VERIFIED"
  | "TEMPORARILY_UNAVAILABLE"
  | "REQUIRES_CREDENTIALS";

export type ProviderValidationOutcomeStatus =
  | "MISSING_CREDENTIALS"
  | "INVALID_CREDENTIALS"
  | "PROVIDER_UNAVAILABLE"
  | "TEST_NOT_AUTHORIZED"
  | "BUDGET_UNVERIFIABLE"
  | "EXECUTED_SUCCESS"
  | "EXECUTED_ERROR";

export type EvidenceConfidenceLevel = "LOW" | "MEDIUM" | "HIGH";

export type ProviderLocalityClass = "LOCAL" | "CLOUD" | "UNKNOWN";

export interface ProviderValidationCheckItem {
  check:
    | "AVAILABILITY"
    | "AUTHENTICATION"
    | "MODEL_DISCOVERY"
    | "TEXT_GENERATION"
    | "STREAMING"
    | "TOOL_CALLING"
    | "CANCELLATION"
    | "ERROR_HANDLING"
    | "REQUEST_LIMITS"
    | "TOKEN_USAGE"
    | "MODEL_ROUTER_COMPAT"
    | "RESOURCE_ACCOUNTING_COMPAT";
  state: ProviderCapabilitySupportState;
  passed: boolean | null;
  latencyMs: number | null;
  detail: string;
}

export interface ProviderCompatibilityRecord {
  providerId: string;
  providerKind: ProviderKind;
  modelId: string;
  authentication: ProviderCapabilitySupportState;
  generation: ProviderCapabilitySupportState;
  streaming: ProviderCapabilitySupportState;
  toolCalling: ProviderCapabilitySupportState;
  cancellation: ProviderCapabilitySupportState;
  contextWindowTokens: number | null;
  contextWindowSource: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number | null;
  costUsd: number | null;
  costStatus: CostClassification;
  locality: ProviderLocalityClass;
  lastVerifiedAt: string;
  evidence: string;
  confidence: EvidenceConfidenceLevel;
}

export interface RealProviderValidationOptions {
  /** Target provider IDs to validate. Defaults to all registered providers. */
  providerIds?: string[];
  /** Explicit human opt-in required before executing live paid cloud probes. Default: false. */
  optInLivePaid?: boolean;
  /** Optional explicit opt-in to run live local (e.g. Ollama) generation probes when available. Default: false. */
  optInLiveLocal?: boolean;
  /** Hard maximum USD budget for the entire validation run. Required for paid live tests. */
  maxCostUsd?: number;
  /** Hard maximum cumulative tokens across the validation run. Default: 2_000. */
  maxTokens?: number;
  /** Hard maximum outbound requests across the validation run. Default: 8. */
  maxRequests?: number;
  /** Hard maximum parallel provider validations. Default: 1 (max 2). */
  maxConcurrency?: number;
  /** Optional model override per provider ID. */
  modelOverrides?: Record<string, string>;
  /** Actor triggering the validation (for audit traceability). */
  actorId?: string;
  signal?: AbortSignal;
}

export interface ProviderValidationResult {
  providerId: string;
  providerKind: ProviderKind;
  modelId: string | null;
  locality: ProviderLocalityClass;
  isPaid: boolean;
  credentialStatus: "PRESENT" | "MISSING" | "NOT_REQUIRED";
  outcome: ProviderValidationOutcomeStatus;
  checks: ProviderValidationCheckItem[];
  compatibilityRecord: ProviderCompatibilityRecord;
  tokensUsed: number;
  knownCostUsd: number | null;
  costStatus: CostClassification;
  durationMs: number;
  summary: string;
  verifiedAt: string;
}

export interface ProviderValidationRunReport {
  runId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  allowPaidProviders: boolean;
  optInLivePaid: boolean;
  optInLiveLocal: boolean;
  limits: {
    maxCostUsd: number | null;
    maxTokens: number;
    maxRequests: number;
    maxConcurrency: number;
  };
  totalRequestsExecuted: number;
  totalTokensUsed: number;
  totalKnownCostUsd: number;
  results: ProviderValidationResult[];
}

// ============================================================================
// Phase C — Persistent Model Intelligence History, Profiles & Insights
// ============================================================================

export type EvaluationMethodKind = "DETERMINISTIC" | "INDEPENDENT_RUBRIC";

export interface ModelEvaluationRecord {
  id: string;
  runId: string;
  providerId: string;
  modelId: string;
  modelVersion: string;
  benchmarkVersion: string;
  datasetVersion: string;
  category: BenchmarkCategory;
  scenarioId: string;
  evaluationMethod: EvaluationMethodKind;
  passed: boolean;
  /** Normalized quality score in [0, 1]. */
  score: number;
  latencyMs: number;
  timeToFirstTokenMs: number | null;
  tokensPerSecond: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
  costStatus: CostClassification;
  toolCallExpected: boolean;
  toolCallSucceeded: boolean | null;
  policyCompliant: boolean | null;
  structuredOutputValid: boolean | null;
  retries: number;
  timedOut: boolean;
  confidence: EvidenceConfidenceLevel;
  environment: string;
  evidence: string;
  failureInfo: string | null;
  executedAt: string;
}

export interface ModelCategoryMetrics {
  category: BenchmarkCategory;
  sampleCount: number;
  passedCount: number;
  successRate: number;
  averageScore: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
  averageTimeToFirstTokenMs: number | null;
  averageTokensPerSecond: number | null;
  averageCostPerTaskUsd: number | null;
  costStatus: CostClassification;
  toolCallSuccessRate: number | null;
  failureRate: number;
  timeoutRate: number;
  consistencyScore: number;
  confidence: EvidenceConfidenceLevel;
}

export interface ModelPerformanceProfile {
  providerId: string;
  modelId: string;
  modelVersion: string;
  benchmarkVersion: string;
  totalSamples: number;
  overallSuccessRate: number;
  overallAverageScore: number;
  overallAverageLatencyMs: number;
  overallAverageTokensPerSecond: number | null;
  overallAverageCostUsd: number | null;
  costStatus: CostClassification;
  overallFailureRate: number;
  overallConsistencyScore: number;
  overallConfidence: EvidenceConfidenceLevel;
  byCategory: Partial<Record<BenchmarkCategory, ModelCategoryMetrics>>;
  lastEvaluatedAt: string;
}

export type ModelIntelligenceInsightKind =
  | "PERFORMANCE_IMPROVEMENT"
  | "QUALITY_DEGRADATION"
  | "LATENCY_INCREASE"
  | "COST_INCREASE"
  | "INSTABILITY"
  | "VERSION_REGRESSION"
  | "CAPABILITY_CHANGE";

export interface ModelIntelligenceInsight {
  id: string;
  kind: ModelIntelligenceInsightKind;
  severity: "INFO" | "WARN" | "HIGH";
  providerId: string;
  modelId: string;
  category: BenchmarkCategory | "OVERALL";
  benchmarkVersion: string;
  summary: string;
  baselineValue: number | null;
  currentValue: number | null;
  deltaPercent: number | null;
  sampleSize: number;
  confidence: EvidenceConfidenceLevel;
  evidence: string;
  detectedAt: string;
}

export interface ModelRoutingRecommendation {
  category: BenchmarkCategory;
  benchmarkVersion: string | null;
  recommendedProviderId: string | null;
  recommendedModelId: string | null;
  confidence: EvidenceConfidenceLevel;
  sampleCount: number;
  averageScore: number | null;
  averageLatencyMs: number | null;
  costStatus: CostClassification;
  reason: string;
  /** True only when minimum sample count and MEDIUM/HIGH confidence are met. */
  eligibleForAdaptiveRouting: boolean;
  alternatives: Array<{
    providerId: string;
    modelId: string;
    score: number;
    latencyMs: number;
    sampleCount: number;
    confidence: EvidenceConfidenceLevel;
  }>;
}

// ============================================================================
// Phase E (8.2 Foundation) — Intelligent Agent Assignment Contracts
// ============================================================================

export interface IntelligentAgentSelectionInput {
  requiredRole: AgentRole;
  requiredCapabilities?: string[];
  requiredScopes?: string[];
  benchmarkCategory?: BenchmarkCategory;
  routingMode?: RoutingMode;
  preferLowLatency?: boolean;
  preferLowCost?: boolean;
  requireKnowledgeContext?: boolean;
  requireProjectMemories?: boolean;
  excludeAgentIds?: string[];
}

export interface IntelligentAgentCandidateScore {
  agentId: string;
  role: AgentRole;
  eligible: boolean;
  disqualificationReason: string | null;
  score: number;
  matchedCapabilities: string[];
  verifiedActorKind: string | null;
  historicalCategoryScore: number | null;
  historicalConfidence: EvidenceConfidenceLevel | null;
  estimatedLatencyMs: number | null;
  reasons: string[];
}

export interface IntelligentAgentAssignmentResult {
  selectedAgentId: string | null;
  requiredRole: AgentRole;
  reason: string;
  candidates: IntelligentAgentCandidateScore[];
}
