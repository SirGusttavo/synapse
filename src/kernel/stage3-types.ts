import type { WorkPlan } from "./work-types.js";

// --- Local & Configured Provider Contracts ---

export type ConfiguredProviderType =
  | "gemini"
  | "openai"
  | "anthropic"
  | "meta"
  | "ollama"
  | "openai-compatible";

export interface ProviderModelCapabilities {
  chat: boolean;
  streaming: boolean;
  toolCalling: boolean;
  structuredOutput: boolean;
  contextWindow: number | null;
  multimodal: boolean;
  verified: boolean;
}

export interface ProviderModelInfo {
  id: string;
  name: string;
  family: string | null;
  parameterSize: string | null;
  sizeBytes: number | null;
  capabilities: ProviderModelCapabilities;
}

export interface ProviderHealthReport {
  providerId: string;
  available: boolean;
  checkedAt: string;
  latencyMs: number | null;
  modelsCount: number | null;
  error: string | null;
}

export interface ProviderConfigRecord {
  id: string;
  type: ConfiguredProviderType;
  displayName: string;
  baseUrl: string | null;
  defaultModel: string | null;
  timeoutMs: number;
  enabled: boolean;
  isDefault: boolean;
  credentialRef: string | null;
  metadata: Record<string, unknown>;
  lastHealth: ProviderHealthReport | null;
  createdAt: string;
  updatedAt: string;
}

// --- OS Credential Vault Contracts ---

export type CredentialVaultBackendId =
  | "windows-credential-manager"
  | "macos-keychain"
  | "linux-secret-service"
  | "unavailable";

export interface CredentialVaultStatus {
  available: boolean;
  backend: CredentialVaultBackendId;
  platform: string;
  reason: string | null;
}

/**
 * Metadata-only record for a credential stored in the OS vault.
 * Secret values are NEVER included in this type.
 */
export interface CredentialMetadataRecord {
  key: string;
  providerId: string | null;
  label: string;
  backend: CredentialVaultBackendId;
  createdAt: string;
  updatedAt: string;
}

// --- Approval Center Contracts ---

export type WorkApprovalStatus = "PENDING" | "APPROVED" | "DENIED";

export interface WorkApprovalRecord {
  id: string;
  workId: string;
  taskId: string | null;
  projectId: string;
  operation: string;
  affectedResources: string[];
  expectedImpact: string;
  reason: string;
  requestedBy: string;
  status: WorkApprovalStatus;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

// --- Command Analyzer (Natural Language -> Work) Contracts ---

export type CommandIntentType =
  | "QUERY_STATUS"
  | "ANALYZE_PROJECT"
  | "CREATE_WORK"
  | "MODIFY_WORKSPACE"
  | "MANAGE_MEMORY"
  | "MANAGE_PROVIDER"
  | "UNKNOWN";

export type CommandRiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type CommandProposedAction =
  | "ANSWER_ONLY"
  | "PROPOSE_WORK_PLAN"
  | "REQUEST_CLARIFICATION"
  | "NAVIGATE_SETTINGS";

export interface NaturalCommandAnalysis {
  id: string;
  rawInput: string;
  intent: CommandIntentType;
  confidence: number;
  resolvedProjectId: string | null;
  resolvedProjectName: string | null;
  objective: string;
  scope: "read-only" | "mutating" | "destructive" | "informational";
  constraints: string[];
  riskLevel: CommandRiskLevel;
  risks: string[];
  requiredPermissions: string[];
  requiresApproval: boolean;
  missingInformation: string[];
  proposedAction: CommandProposedAction;
  proposedPlan: WorkPlan | null;
  queryResponse: string | null;
  strategy: string;
  analyzedAt: string;
}

// --- Execution Observability Contracts ---

export type ExecutionProgressKind =
  | "WORK_STARTED"
  | "WORK_PROGRESS"
  | "TASK_STARTED"
  | "TOOL_EXECUTED"
  | "APPROVAL_REQUIRED"
  | "TASK_COMPLETED"
  | "TASK_FAILED"
  | "WORK_COMPLETED"
  | "WORK_BLOCKED"
  | "WORK_PAUSED"
  | "WORK_CANCELLED";

export interface ExecutionProgressEvent {
  timestamp: string;
  kind: ExecutionProgressKind;
  projectId: string | null;
  workId: string | null;
  taskId: string | null;
  status: string;
  toolName: string | null;
  elapsedMs: number | null;
  summary: string;
  requiresApproval: boolean;
  error: string | null;
}
