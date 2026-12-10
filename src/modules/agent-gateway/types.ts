import type { ProviderHealthReport } from "../../kernel/stage3-types.js";
import type {
  ModelCatalogEntry,
  ProviderHealthSnapshot,
  ProviderStreamChunk,
} from "../../kernel/stage7-types.js";

export interface TextContentBlock {
  type: "text";
  text: string;
}

export interface UserInputProtocolStep {
  type: "user_input";
  content: TextContentBlock[];
}

/**
 * Provider-agnostic opaque state step (e.g., cryptographic reasoning signatures or
 * provider-internal continuation tokens).
 *
 * `ContextManager` persists `payload` verbatim without applying regex redaction so
 * cryptographic signatures are never corrupted. Providers translate only steps matching
 * their own `provider` identifier and ignore foreign provider state safely.
 * Opaque provider state must never be printed to the user interface or written to operational logs.
 */
export interface ProviderStateProtocolStep {
  type: "provider_state";
  provider: string;
  stateType: string;
  payload: Record<string, unknown>;
}

/**
 * Legacy Phase 3 thought step shape retained strictly for backward-compatible reading
 * of existing SQLite sessions. New turns from `GeminiProvider` emit `ProviderStateProtocolStep`.
 */
export interface ThoughtProtocolStep {
  type: "thought";
  signature?: string;
  summary?: unknown[];
}

export interface FunctionCallProtocolStep {
  type: "function_call";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface FunctionResultProtocolStep {
  type: "function_result";
  call_id: string;
  name?: string;
  is_error?: boolean;
  result: string | Record<string, unknown>;
}

export interface ModelOutputProtocolStep {
  type: "model_output";
  content: TextContentBlock[];
}

export type AgentProtocolStep =
  | UserInputProtocolStep
  | ProviderStateProtocolStep
  | ThoughtProtocolStep
  | FunctionCallProtocolStep
  | FunctionResultProtocolStep
  | ModelOutputProtocolStep;

export interface ProviderToolDeclaration {
  type: "function";
  name: string;
  internalName: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

export interface ProviderToolCallRequest {
  callId: string;
  apiFunctionName: string;
  rawArguments: Record<string, unknown>;
}

export type ProviderLocality = "local" | "cloud" | "hybrid";

export type ProviderCostClass = "free" | "low" | "medium" | "high" | "unknown";

export interface ProviderCapabilities {
  readonly supportsToolCalling: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsReasoningState: boolean;
  /**
   * Known context window limit in tokens, or `null` when model-dependent / unknown.
   * Providers must not fabricate capability limits when they are not known with certainty.
   */
  readonly maxContextTokens: number | null;
}

export interface ProviderMetadata {
  readonly id: string;
  readonly displayName: string;
  readonly locality: ProviderLocality;
  readonly costClass: ProviderCostClass;
  readonly capabilities: Readonly<ProviderCapabilities>;
}

/**
 * Provider-agnostic turn request sent by `AgentLoop` through `AgentGateway`.
 * Provider-specific transport details (such as Gemini Interactions API `store: false`)
 * are encapsulated inside each concrete provider implementation.
 */
export interface ProviderTurnRequest {
  model: string;
  systemInstruction: string;
  steps: readonly AgentProtocolStep[];
  tools: readonly ProviderToolDeclaration[];
  providerOptions?: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
}

export type ProviderInteractionStatus =
  | "completed"
  | "requires_action"
  | "failed"
  | "cancelled"
  | "incomplete"
  | "budget_exceeded";

export interface ProviderTurnResponse {
  interactionId: string;
  status: ProviderInteractionStatus;
  outputText: string;
  toolCalls: ProviderToolCallRequest[];
  outputSteps: AgentProtocolStep[];
  usage: TokenUsage;
}

export type ProviderStreamCallback = (chunk: ProviderStreamChunk) => void;

export interface IAgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly metadata: ProviderMetadata;
  isConfigured(): boolean;
  generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse>;
  streamInteraction?(
    request: ProviderTurnRequest,
    onChunk: ProviderStreamCallback,
  ): Promise<ProviderTurnResponse>;
  checkHealth?(signal?: AbortSignal): Promise<ProviderHealthSnapshot | ProviderHealthReport>;
  listAvailableModels?(signal?: AbortSignal): Promise<ModelCatalogEntry[]>;
  generateEmbeddings?(model: string, inputs: string[], signal?: AbortSignal): Promise<number[][]>;
}
