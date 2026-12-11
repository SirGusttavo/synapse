import type { ConfiguredProviderType } from "./stage3-types.js";
import type { ModelTaskProfile } from "./stage5-types.js";

// ============================================================================
// Stage 7 — AI Intelligence, Provider Infrastructure & Multi-Agent Orchestration
// Pure kernel domain contracts (ZERO outgoing imports outside src/kernel/)
// ============================================================================

export type ProviderKind = ConfiguredProviderType;

export type ProviderHealthState =
  | "HEALTHY"
  | "DEGRADED"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "UNCONFIGURED";

export interface ProviderHealthSnapshot {
  providerId: string;
  providerKind: ProviderKind;
  state: ProviderHealthState;
  available: boolean;
  latencyMs: number | null;
  modelsCount: number | null;
  consecutiveFailures: number;
  rateLimitedUntil: string | null;
  lastError: string | null;
  checkedAt: string;
}

export type NormalizedProviderErrorCode =
  | "AUTH_FAILED"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "NETWORK"
  | "INVALID_REQUEST"
  | "CONTEXT_LENGTH"
  | "PROVIDER_UNAVAILABLE"
  | "CANCELLED"
  | "POLICY_DENIED"
  | "UNKNOWN";

export interface NormalizedProviderError {
  code: NormalizedProviderErrorCode;
  message: string;
  providerId: string;
  model?: string;
  httpStatus?: number;
  retryable: boolean;
  retryAfterMs?: number;
}

export interface ProviderStreamChunk {
  type: "delta" | "tool_call" | "usage" | "done" | "error";
  textDelta?: string;
  toolCall?: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
  finishReason?: string;
  error?: string;
}

// --- Model Intelligence & Catalog Contracts ---

export const ALL_ROUTING_MODES = [
  "AUTO",
  "PREFERRED_PROVIDER",
  "PREFERRED_MODEL",
  "LOCAL_FIRST",
  "COST_OPTIMIZED",
  "QUALITY_OPTIMIZED",
  "LOW_LATENCY",
  "PRIVACY_FIRST",
  "MANUAL",
] as const;

export type RoutingMode = (typeof ALL_ROUTING_MODES)[number];

export type ModelQualityTier = "BASIC" | "STANDARD" | "HIGH" | "FRONTIER";
export type ModelSpeedTier = "FAST" | "BALANCED" | "THOROUGH";
export type ModelPrivacyClass = "LOCAL_PRIVATE" | "CLOUD_STANDARD";
export type CostClassification = "FREE_LOCAL" | "KNOWN" | "UNKNOWN";

export interface ModelPricingRecord {
  currency: "USD";
  /** Verified USD per 1M input tokens, or null if unverified/unknown. Never fabricated. */
  inputPerMillionUsd: number | null;
  /** Verified USD per 1M output tokens, or null if unverified/unknown. Never fabricated. */
  outputPerMillionUsd: number | null;
  source: string;
  verifiedAt: string | null;
  verified: boolean;
}

export interface ModelCapabilitySpec {
  supportsToolCalling: boolean;
  supportsStreaming: boolean;
  supportsStructuredOutput: boolean;
  supportsReasoning: boolean;
  supportsVision: boolean;
  supportsAudio: boolean;
  supportsEmbeddings: boolean;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
}

export interface ModelCatalogEntry {
  id: string;
  providerId: string;
  providerKind: ProviderKind;
  displayName: string;
  family: string;
  qualityTier: ModelQualityTier;
  speedTier: ModelSpeedTier;
  privacyClass: ModelPrivacyClass;
  isPaid: boolean;
  capabilities: ModelCapabilitySpec;
  pricing: ModelPricingRecord;
  enabled: boolean;
  deprecated: boolean;
  source: "CATALOG_DEFAULT" | "LIVE_DISCOVERY" | "USER_OVERRIDE";
  updatedAt: string;
}

export interface ModelHealthRecord {
  providerId: string;
  modelId: string;
  status: "HEALTHY" | "DEGRADED" | "UNAVAILABLE" | "COOLDOWN";
  consecutiveFailures: number;
  totalCalls: number;
  failedCalls: number;
  averageLatencyMs: number | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  cooldownUntil: string | null;
  lastErrorCode: NormalizedProviderErrorCode | null;
}

export type TaskComplexityLevel = "LOW" | "MEDIUM" | "HIGH";

export interface ModelSelectionCriteria {
  profile: ModelTaskProfile;
  mode: RoutingMode;
  projectId?: string;
  workOrderId?: string;
  preferredProviderId?: string;
  preferredModelId?: string;
  manualProviderId?: string;
  manualModelId?: string;
  requireToolCalling?: boolean;
  requireStreaming?: boolean;
  requireStructuredOutput?: boolean;
  requireVision?: boolean;
  requireEmbeddings?: boolean;
  minContextTokens?: number;
  maxEstimatedCostUsd?: number;
  maxLatencyMs?: number;
  privacyRequired?: boolean;
  complexity?: TaskComplexityLevel;
  estimatedInputTokens?: number;
  expectedOutputTokens?: number;
}

export interface RoutingCandidateEvaluation {
  providerId: string;
  modelId: string;
  eligible: boolean;
  score: number;
  reason: string;
}

export interface ModelRoutingDecision {
  decisionId: string;
  projectId?: string | null;
  workOrderId?: string | null;
  selected: boolean;
  providerId: string | null;
  modelId: string | null;
  providerKind: ProviderKind | null;
  mode: RoutingMode;
  profile: ModelTaskProfile;
  locality: "local" | "cloud" | "hybrid" | "offline";
  isPaid: boolean;
  estimatedInputTokens: number;
  estimatedCostUsd: number | null;
  costStatus: CostClassification;
  fallbackChain: Array<{ providerId: string; modelId: string }>;
  consideredCandidates: RoutingCandidateEvaluation[];
  reason: string;
  blockedByPolicy: boolean;
  deterministicFallback: boolean;
  decidedAt: string;
}

// --- AI Resource & Cost Accounting Contracts ---

export interface ExecutionBudgetConfig {
  maxTokensPerExecution?: number;
  maxCostUsdPerExecution?: number;
  maxProviderRequestsPerMinute?: number;
  maxConcurrentAiCalls?: number;
}

export type AiExecutionStatus = "COMPLETED" | "FAILED" | "CANCELLED" | "FALLBACK_SUCCEEDED";

export interface AiExecutionAccountingRecord {
  id: string;
  requestId: string;
  correlationId: string | null;
  projectId: string | null;
  workOrderId: string | null;
  workId: string | null;
  taskId: string | null;
  agentId: string | null;
  providerId: string;
  modelId: string;
  routingMode: RoutingMode;
  profile: ModelTaskProfile;
  status: AiExecutionStatus;
  estimatedInputTokens: number;
  inputTokens: number | null;
  outputTokens: number | null;
  thoughtTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
  costStatus: CostClassification;
  durationMs: number;
  retries: number;
  fallbackUsed: boolean;
  errorCode: NormalizedProviderErrorCode | null;
  recordedAt: string;
}

export interface ProjectAiUsageSummary {
  projectId: string | null;
  totalRequests: number;
  completedRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  knownCostUsd: number;
  unknownCostRequests: number;
  unknownTokenRequests: number;
  byProvider: Record<
    string,
    {
      requests: number;
      failedRequests: number;
      tokens: number;
      knownCostUsd: number;
      unknownCostRequests: number;
    }
  >;
}

// --- Agent System & Multi-Agent Orchestration Contracts ---

export const ALL_AGENT_ROLES = [
  "ARCHITECT",
  "DEVELOPER",
  "RESEARCHER",
  "ANALYST",
  "REVIEWER",
  "COORDINATOR",
] as const;

export type AgentRole = (typeof ALL_AGENT_ROLES)[number];

export const ALL_ORCHESTRATION_STRATEGIES = [
  "SEQUENTIAL",
  "PARALLEL",
  "HIERARCHICAL",
  "REVIEW_BASED",
  "CONSENSUS",
] as const;

export type OrchestrationStrategyKind = (typeof ALL_ORCHESTRATION_STRATEGIES)[number];

export const ALL_ORCHESTRATION_AUTONOMY_LEVELS = [
  "OBSERVE",
  "ASSIST",
  "SUPERVISED",
  "AUTONOMOUS",
] as const;

export type OrchestrationAutonomyLevel = (typeof ALL_ORCHESTRATION_AUTONOMY_LEVELS)[number];

export type AgentProfileStatus = "ACTIVE" | "PAUSED" | "DISABLED";

export interface AgentModelPreferences {
  routingMode: RoutingMode;
  preferredProfile: ModelTaskProfile;
  preferredProviderId?: string;
  preferredModelId?: string;
  requireToolCalling?: boolean;
  requireStructuredOutput?: boolean;
}

export interface AgentExecutionLimits {
  maxTokens: number;
  maxDurationMs: number;
  maxRetries: number;
  maxToolCalls: number;
}

export interface AgentContextRequirements {
  maxChars: number;
  includeProjectMemories: boolean;
  includeKnowledge: boolean;
  includeUpstreamArtifacts: boolean;
}

export interface AgentProfileRecord {
  id: string;
  actorId: string;
  name: string;
  description: string;
  role: AgentRole;
  instructions: string;
  capabilities: string[];
  restrictions: string[];
  modelPreferences: AgentModelPreferences;
  allowedScopes: string[];
  executionLimits: AgentExecutionLimits;
  contextRequirements: AgentContextRequirements;
  status: AgentProfileStatus;
  createdAt: string;
  updatedAt: string;
}

export type OrchestrationNodeStatus =
  | "PENDING"
  | "READY"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED"
  | "CANCELLED";

export interface OrchestrationNodeProvenance {
  requestId: string;
  providerId: string;
  modelId: string;
  routingMode: RoutingMode;
  untrusted: true;
  validated: boolean;
  injectionWarnings: string[];
  costStatus: CostClassification;
  totalTokens: number | null;
  actualCostUsd: number | null;
  durationMs: number;
}

export interface OrchestrationTaskNode {
  key: string;
  title: string;
  objective: string;
  assignedAgentId: string;
  assignedRole: AgentRole;
  dependsOn: string[];
  parallelGroup?: string;
  profile: ModelTaskProfile;
  requiresHumanApproval: boolean;
  hasSideEffects: boolean;
  contextScopes: string[];
  status: OrchestrationNodeStatus;
  approvalId?: string | null;
  checkpointId?: string | null;
  attemptCount: number;
  maxRetries: number;
  resultSummary?: string | null;
  resultArtifact?: string | null;
  provenance?: OrchestrationNodeProvenance | null;
  error?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface OrchestrationHandoffRecord {
  id: string;
  runId: string;
  projectId?: string | null;
  workOrderId?: string | null;
  fromAgentId: string;
  toAgentId: string;
  fromTaskKey: string;
  toTaskKey: string;
  depth: number;
  payloadSummary: string;
  contentDigest: string;
  redacted: true;
  untrustedSource: true;
  injectionChecked: boolean;
  injectionBlocked: boolean;
  createdAt: string;
}

export type OrchestrationCheckpointState =
  | "STARTED"
  | "COMPLETED"
  | "FAILED"
  | "WAITING_APPROVAL"
  | "CANCELLED";

export interface OrchestrationCheckpointRecord {
  id: string;
  runId: string;
  taskKey: string;
  state: OrchestrationCheckpointState;
  idempotencyKey: string;
  outputDigest: string | null;
  outputSummary: string | null;
  attemptNumber: number;
  createdAt: string;
}

export type OrchestrationRunStatus =
  | "PLANNING"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "IN_REVIEW"
  | "COMPLETED"
  | "PARTIAL"
  | "FAILED"
  | "CANCELLED";

export interface OrchestrationRunRecord {
  id: string;
  correlationId: string;
  projectId: string;
  workOrderId: string;
  rootWorkId: string | null;
  objective: string;
  complexity: TaskComplexityLevel;
  strategy: OrchestrationStrategyKind;
  autonomyLevel: OrchestrationAutonomyLevel;
  routingMode: RoutingMode;
  coordinatorAgentId: string;
  status: OrchestrationRunStatus;
  maxAgents: number;
  maxHandoffDepth: number;
  currentHandoffDepth: number;
  nodes: OrchestrationTaskNode[];
  handoffs: OrchestrationHandoffRecord[];
  reviewVerdictId: string | null;
  reviewApproved: boolean;
  finalSummary: string | null;
  totalTokens: number | null;
  knownCostUsd: number;
  unknownCostCalls: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
