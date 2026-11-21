export interface TextContentBlock {
  type: "text";
  text: string;
}

export interface UserInputProtocolStep {
  type: "user_input";
  content: TextContentBlock[];
}

/**
 * Opaque thought step returned by Gemini reasoning models in the Interactions API.
 * Must be echoed back verbatim in stateless mode (`store: false`).
 * `signature` must never be altered by regex redaction, and thoughts must never
 * be printed to the user interface or written to operational logs.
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

export interface ProviderTurnRequest {
  model: string;
  systemInstruction: string;
  steps: readonly AgentProtocolStep[];
  tools: readonly ProviderToolDeclaration[];
  store: false;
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

export interface IAgentProvider {
  readonly id: string;
  readonly displayName: string;
  isConfigured(): boolean;
  generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse>;
}
