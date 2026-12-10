import { GoogleGenAI, type Interactions } from "@google/genai";
import { AgentProviderError } from "../../../kernel/errors.js";
import type { ProviderHealthSnapshot } from "../../../kernel/stage7-types.js";
import { redactText } from "../../security/redactor.js";
import type {
  AgentProtocolStep,
  IAgentProvider,
  ProviderInteractionStatus,
  ProviderMetadata,
  ProviderStreamCallback,
  ProviderToolCallRequest,
  ProviderTurnRequest,
  ProviderTurnResponse,
  TextContentBlock,
  TokenUsage,
} from "../types.js";
import {
  classifyHttpErrorCode,
  normalizeProviderError,
  parseRetryAfterMs,
} from "./error-normalizer.js";

export interface GeminiInteractionsClient {
  create(
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal; retries?: { strategy: "none" } },
  ): Promise<GeminiRawInteractionResponse>;
}

export interface GeminiRawInteractionResponse {
  id: string;
  status?: string;
  output_text?: string;
  steps?: unknown[];
  outputs?: unknown[];
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
    total_tokens?: number;
  };
  errors?: Array<{ code?: number | string; message?: string }>;
}

export interface GeminiProviderOptions {
  apiKey?: string;
  resolveApiKey?: () => string | null;
  hasApiKey?: () => boolean;
  client?: GeminiInteractionsClient;
}

function isRetryableStatusCode(code: unknown): boolean {
  const num = typeof code === "number" ? code : Number(code);
  return num === 408 || num === 429 || num === 500 || num === 502 || num === 503 || num === 504;
}

function classifyProviderError(error: unknown): { message: string; retryable: boolean } {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const sanitized = redactText(rawMessage);

  const statusMatch = /\b(400|401|403|404|408|429|500|502|503|504)\b/.exec(sanitized);
  const statusFromProp =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status: unknown }).status
      : undefined;

  const retryable =
    isRetryableStatusCode(statusFromProp) ||
    (statusMatch !== null && isRetryableStatusCode(Number(statusMatch[1]))) ||
    /rate limit|quota|econnreset|econnrefused|unavailable/i.test(sanitized);

  return { message: sanitized, retryable };
}

function normalizeStatus(
  rawStatus: string | undefined,
  hasToolCalls: boolean,
): ProviderInteractionStatus {
  if (hasToolCalls) {
    return "requires_action";
  }
  switch (rawStatus) {
    case "completed":
    case "requires_action":
    case "failed":
    case "cancelled":
    case "incomplete":
    case "budget_exceeded":
      return rawStatus;
    default:
      return "completed";
  }
}

function extractTextBlocks(rawContent: unknown): TextContentBlock[] {
  if (!Array.isArray(rawContent)) {
    return [];
  }
  const blocks: TextContentBlock[] = [];
  for (const item of rawContent) {
    if (
      typeof item === "object" &&
      item !== null &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
    ) {
      blocks.push({
        type: "text",
        text: (item as { text: string }).text,
      });
    }
  }
  return blocks;
}

/**
 * Translates SYNAPSE provider-agnostic protocol steps into Gemini Interactions API
 * wire steps, unwrapping Gemini-owned `provider_state` envelopes back into native
 * `thought` steps verbatim while safely ignoring state owned by other providers.
 */
function serializeStepsForGemini(steps: readonly AgentProtocolStep[]): Record<string, unknown>[] {
  const wireSteps: Record<string, unknown>[] = [];

  for (const step of steps) {
    if (step.type === "provider_state") {
      if (step.provider === "gemini" && step.stateType === "thought") {
        wireSteps.push({
          type: "thought",
          ...step.payload,
        });
      }
      // Foreign provider opaque state is intentionally skipped
      continue;
    }

    wireSteps.push(step as unknown as Record<string, unknown>);
  }

  return wireSteps;
}

/**
 * Google Gemini provider built on the official `@google/genai` Interactions API.
 * Encapsulates Gemini-specific stateless protocol rules (`store: false`, no
 * `previous_interaction_id`, and opaque `thought` signature translation via `provider_state`).
 */
export class GeminiProvider implements IAgentProvider {
  public readonly id = "gemini";
  public readonly displayName = "Google Gemini (Interactions API)";
  public readonly metadata: ProviderMetadata = Object.freeze({
    id: "gemini",
    displayName: "Google Gemini (Interactions API)",
    locality: "cloud",
    costClass: "medium",
    capabilities: Object.freeze({
      supportsToolCalling: true,
      supportsStreaming: false,
      supportsReasoningState: true,
      // Model-dependent across gemini-* variants; kept null rather than fabricating a fixed limit
      maxContextTokens: null,
    }),
  });

  private readonly apiKey?: string;
  private readonly resolveApiKeyFn?: () => string | null;
  private readonly hasApiKeyFn?: () => boolean;
  private readonly injectedClient?: GeminiInteractionsClient;
  private sdkClient?: GeminiInteractionsClient;
  private sdkClientKey?: string;

  constructor(options: GeminiProviderOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.resolveApiKeyFn = options.resolveApiKey;
    this.hasApiKeyFn = options.hasApiKey;
    this.injectedClient = options.client;
  }

  private getApiKey(): string | undefined {
    const resolved = this.resolveApiKeyFn?.()?.trim();
    if (resolved) return resolved;
    return this.apiKey;
  }

  public isConfigured(): boolean {
    if (this.injectedClient || this.apiKey) return true;
    if (this.hasApiKeyFn) return this.hasApiKeyFn();
    return Boolean(this.getApiKey());
  }

  private getInteractionsClient(): GeminiInteractionsClient {
    if (this.injectedClient) {
      return this.injectedClient;
    }
    const effectiveKey = this.getApiKey();
    if (!effectiveKey) {
      throw new AgentProviderError(
        "GEMINI_API_KEY is not configured. Define GEMINI_API_KEY in CredentialVault, local .env, or environment.",
        { details: { provider: this.id, normalizedCode: "AUTH_FAILED", retryable: false } },
      );
    }
    if (!this.sdkClient || this.sdkClientKey !== effectiveKey) {
      const genAi = new GoogleGenAI({ apiKey: effectiveKey });
      this.sdkClient = genAi.interactions as unknown as GeminiInteractionsClient;
      this.sdkClientKey = effectiveKey;
    }
    return this.sdkClient;
  }

  public async checkHealth(): Promise<ProviderHealthSnapshot> {
    const configured = this.isConfigured();
    return {
      providerId: this.id,
      providerKind: "gemini",
      state: configured ? "HEALTHY" : "UNCONFIGURED",
      available: configured,
      latencyMs: configured ? 0 : null,
      modelsCount: configured ? 1 : 0,
      consecutiveFailures: 0,
      rateLimitedUntil: null,
      lastError: configured ? null : "GEMINI_API_KEY not configured",
      checkedAt: new Date().toISOString(),
    };
  }

  public async streamInteraction(
    request: ProviderTurnRequest,
    onChunk: ProviderStreamCallback,
  ): Promise<ProviderTurnResponse> {
    const response = await this.generateInteraction(request);
    if (response.outputText.length > 0) {
      onChunk({ type: "delta", textDelta: response.outputText });
    }
    for (const tc of response.toolCalls) {
      onChunk({
        type: "tool_call",
        toolCall: { id: tc.callId, name: tc.apiFunctionName, arguments: tc.rawArguments },
      });
    }
    onChunk({ type: "usage", usage: { ...response.usage } });
    onChunk({
      type: "done",
      finishReason: response.toolCalls.length > 0 ? "tool_calls" : "stop",
    });
    return response;
  }

  public async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
    const client = this.getInteractionsClient();

    // Stateless mode (`store: false`, no `previous_interaction_id`) is encapsulated inside GeminiProvider
    const params: Interactions.CreateModelInteractionParamsNonStreaming = {
      model: request.model,
      store: false,
      stream: false,
      system_instruction: request.systemInstruction,
      input: serializeStepsForGemini(request.steps) as unknown as Interactions.Step[],
      tools: request.tools.map((tool) => ({
        type: "function" as const,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    };

    let rawResponse: GeminiRawInteractionResponse;
    try {
      // Disable @google/genai's internal 4-retry loop so AgentGateway is the sole retry controller
      rawResponse = await client.create(params as unknown as Record<string, unknown>, {
        signal: request.signal,
        retries: { strategy: "none" },
      });
    } catch (error) {
      const { message, retryable } = classifyProviderError(error);
      const norm = normalizeProviderError(error, this.id, request.model);
      const retryAfterHeader =
        typeof error === "object" &&
        error !== null &&
        "headers" in error &&
        typeof (error as { headers?: { get?: (k: string) => string | null } }).headers?.get ===
          "function"
          ? (error as { headers: { get: (k: string) => string | null } }).headers.get("retry-after")
          : null;
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader) ?? norm.retryAfterMs;
      const classified = classifyHttpErrorCode(norm.httpStatus, message);
      throw new AgentProviderError(`Gemini Interactions API request failed: ${message}`, {
        details: {
          provider: this.id,
          model: request.model,
          httpStatus: norm.httpStatus,
          normalizedCode: classified.code,
          retryable: retryable || norm.retryable,
          retryAfterMs,
        },
        cause: error,
      });
    }

    if (!rawResponse || typeof rawResponse !== "object") {
      throw new AgentProviderError("Gemini returned a null or non-object interaction response", {
        details: { provider: this.id, model: request.model, retryable: false },
      });
    }

    if (rawResponse.status === "failed" || (rawResponse.errors && rawResponse.errors.length > 0)) {
      const errMsg =
        rawResponse.errors?.map((e) => e.message ?? String(e.code ?? "error")).join("; ") ??
        "Interaction returned status=failed";
      throw new AgentProviderError(`Gemini interaction failed: ${redactText(errMsg)}`, {
        details: { provider: this.id, model: request.model, retryable: false },
      });
    }

    if (
      rawResponse.status === "cancelled" ||
      rawResponse.status === "incomplete" ||
      rawResponse.status === "budget_exceeded" ||
      rawResponse.status === "requires_continuation"
    ) {
      throw new AgentProviderError(
        `Gemini interaction did not complete normally (status=${rawResponse.status})`,
        {
          details: {
            provider: this.id,
            model: request.model,
            status: rawResponse.status,
            retryable: false,
          },
        },
      );
    }

    const rawSteps = Array.isArray(rawResponse.steps)
      ? rawResponse.steps
      : Array.isArray(rawResponse.outputs)
        ? rawResponse.outputs
        : [];

    const outputSteps: AgentProtocolStep[] = [];
    const toolCalls: ProviderToolCallRequest[] = [];
    const seenCallIdsInTurn = new Set<string>();
    const collectedTexts: string[] = [];

    for (const rawStep of rawSteps) {
      if (typeof rawStep !== "object" || rawStep === null) {
        continue;
      }
      const stepObj = rawStep as Record<string, unknown>;
      const stepType = stepObj.type;

      if (stepType === "thought") {
        // Wrap Gemini thought + cryptographic signature inside opaque provider_state (no regex redaction!)
        const payload: Record<string, unknown> = {
          ...(typeof stepObj.signature === "string" ? { signature: stepObj.signature } : {}),
          ...(Array.isArray(stepObj.summary) ? { summary: stepObj.summary } : {}),
        };
        outputSteps.push({
          type: "provider_state",
          provider: this.id,
          stateType: "thought",
          payload,
        });
        continue;
      }

      if (stepType === "function_call") {
        const callId = typeof stepObj.id === "string" ? stepObj.id.trim() : "";
        const apiFunctionName = typeof stepObj.name === "string" ? stepObj.name.trim() : "";

        if (!callId || !apiFunctionName) {
          throw new AgentProviderError(
            "Gemini returned a malformed function_call step missing id or name",
            { details: { provider: this.id, retryable: false } },
          );
        }

        if (seenCallIdsInTurn.has(callId)) {
          throw new AgentProviderError(
            `Gemini returned duplicate function_call id '${redactText(callId)}' within the same interaction`,
            { details: { provider: this.id, callId: redactText(callId), retryable: false } },
          );
        }

        if (
          stepObj.arguments === undefined ||
          stepObj.arguments === null ||
          typeof stepObj.arguments !== "object" ||
          Array.isArray(stepObj.arguments)
        ) {
          throw new AgentProviderError(
            `Gemini returned a malformed function_call step '${redactText(apiFunctionName)}' with non-object arguments`,
            { details: { provider: this.id, callId: redactText(callId), retryable: false } },
          );
        }

        const rawArgs = stepObj.arguments as Record<string, unknown>;
        seenCallIdsInTurn.add(callId);

        outputSteps.push({
          type: "function_call",
          id: callId,
          name: apiFunctionName,
          arguments: rawArgs,
        });

        toolCalls.push({
          callId,
          apiFunctionName,
          rawArguments: rawArgs,
        });
        continue;
      }

      if (stepType === "model_output") {
        if (typeof stepObj.error === "object" && stepObj.error !== null) {
          const errObj = stepObj.error as { code?: unknown; message?: unknown };
          const msg =
            typeof errObj.message === "string"
              ? errObj.message
              : `code=${String(errObj.code ?? "unknown")}`;
          throw new AgentProviderError(
            `Gemini model_output step reported error: ${redactText(msg)}`,
            {
              details: { provider: this.id, model: request.model, retryable: false },
            },
          );
        }

        const textBlocks = extractTextBlocks(stepObj.content);
        if (textBlocks.length > 0) {
          outputSteps.push({
            type: "model_output",
            content: textBlocks,
          });
          for (const block of textBlocks) {
            collectedTexts.push(block.text);
          }
        }
        continue;
      }

      // Some response payloads emit direct text content block inside outputs
      if (stepType === "text" && typeof stepObj.text === "string") {
        const block: TextContentBlock = { type: "text", text: stepObj.text };
        outputSteps.push({
          type: "model_output",
          content: [block],
        });
        collectedTexts.push(stepObj.text);
      }
    }

    const outputText =
      typeof rawResponse.output_text === "string" && rawResponse.output_text.length > 0
        ? rawResponse.output_text
        : collectedTexts.join("");

    // If output_text was provided at top-level without an explicit model_output step, synthesize one for stateless replay
    if (
      outputText.length > 0 &&
      !outputSteps.some((s) => s.type === "model_output") &&
      toolCalls.length === 0
    ) {
      outputSteps.push({
        type: "model_output",
        content: [{ type: "text", text: outputText }],
      });
    }

    if (rawResponse.status === "requires_action" && toolCalls.length === 0) {
      throw new AgentProviderError(
        "Gemini interaction returned status=requires_action without any function_call steps",
        { details: { provider: this.id, model: request.model, retryable: false } },
      );
    }

    if (toolCalls.length === 0 && outputSteps.length === 0 && outputText.length === 0) {
      throw new AgentProviderError(
        "Gemini returned an empty interaction response with no output steps, text or tool calls",
        { details: { provider: this.id, model: request.model, retryable: false } },
      );
    }

    const inputTokens = rawResponse.usage?.total_input_tokens ?? 0;
    const outputTokens = rawResponse.usage?.total_output_tokens ?? 0;
    const thoughtTokens = rawResponse.usage?.total_thought_tokens ?? 0;
    const totalTokens =
      rawResponse.usage?.total_tokens ?? inputTokens + outputTokens + thoughtTokens;

    const usage: TokenUsage = {
      inputTokens,
      outputTokens,
      thoughtTokens,
      totalTokens,
    };

    return {
      interactionId: rawResponse.id || "stateless-interaction",
      status: normalizeStatus(rawResponse.status, toolCalls.length > 0),
      outputText,
      toolCalls,
      outputSteps,
      usage,
    };
  }
}
