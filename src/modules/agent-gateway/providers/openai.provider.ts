import crypto from "node:crypto";
import type { ModelCatalogEntry, ProviderHealthSnapshot } from "../../../kernel/stage7-types.js";
import { redactText } from "../../security/redactor.js";
import type {
  AgentProtocolStep,
  IAgentProvider,
  ProviderMetadata,
  ProviderStreamCallback,
  ProviderToolCallRequest,
  ProviderTurnRequest,
  ProviderTurnResponse,
  TokenUsage,
} from "../types.js";
import {
  classifyHttpErrorCode,
  createNormalizedProviderError,
  normalizeProviderError,
  parseRetryAfterMs,
} from "./error-normalizer.js";
import { validateProviderBaseUrl } from "./local-http.js";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export interface OpenAIProviderOptions {
  id?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  resolveApiKey?: () => string | null;
  hasApiKey?: () => boolean;
  timeoutMs?: number;
  organizationId?: string;
  /** Optional fetch implementation for deterministic contract testing without live network calls. */
  fetchImpl?: typeof fetch;
}

interface OpenAIChatCompletionResponse {
  id?: string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { message?: string; type?: string; code?: string };
}

/**
 * Serializes SYNAPSE protocol steps into valid OpenAI Chat Completions messages,
 * coalescing consecutive assistant `model_output` and `function_call` steps into
 * a single `assistant` message so multi-tool and text+tool turns satisfy wire rules.
 */
export function serializeOpenAIMessages(
  systemInstruction: string,
  steps: readonly AgentProtocolStep[],
): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: systemInstruction });
  }

  for (const step of steps) {
    if (step.type === "user_input") {
      const text = step.content.map((b) => b.text).join("\n");
      messages.push({ role: "user", content: text });
    } else if (step.type === "model_output") {
      const text = step.content.map((b) => b.text).join("\n");
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant" && !Array.isArray(prev.tool_calls)) {
        prev.content = prev.content ? `${String(prev.content)}\n${text}` : text;
      } else {
        messages.push({ role: "assistant", content: text });
      }
    } else if (step.type === "function_call") {
      const tc = {
        id: step.id,
        type: "function",
        function: {
          name: step.name,
          arguments: JSON.stringify(step.arguments),
        },
      };
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant") {
        const list = Array.isArray(prev.tool_calls) ? (prev.tool_calls as unknown[]) : [];
        list.push(tc);
        prev.tool_calls = list;
      } else {
        messages.push({
          role: "assistant",
          content: null,
          tool_calls: [tc],
        });
      }
    } else if (step.type === "function_result") {
      messages.push({
        role: "tool",
        tool_call_id: step.call_id,
        content: typeof step.result === "string" ? step.result : JSON.stringify(step.result),
      });
    }
  }
  return messages;
}

function parseToolArgsOrThrow(
  raw: string | undefined,
  providerId: string,
  model: string,
  toolName: string,
): Record<string, unknown> {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to structured error
  }
  throw createNormalizedProviderError({
    code: "INVALID_REQUEST",
    message: `OpenAI returned malformed JSON arguments for tool '${toolName}'`,
    providerId,
    model,
    retryable: false,
  });
}

/**
 * Official OpenAI REST provider (`POST /v1/chat/completions`, SSE streaming with
 * `stream_options.include_usage`, `POST /v1/embeddings`, and `GET /v1/models`).
 * Uses native Node.js `fetch` (zero extra runtime dependencies) and resolves keys
 * lazily via CredentialVault / ProviderCredentialResolver.
 */
export class OpenAIProvider implements IAgentProvider {
  public readonly id: string;
  public readonly displayName: string;
  public readonly metadata: ProviderMetadata;

  private readonly baseUrl: string;
  private readonly staticApiKey?: string;
  private readonly resolveApiKeyFn?: () => string | null;
  private readonly hasApiKeyFn?: () => boolean;
  private readonly timeoutMs: number;
  private readonly organizationId?: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAIProviderOptions = {}) {
    this.id = options.id ?? "openai";
    this.displayName = options.displayName ?? "OpenAI (Official API)";
    const rawUrl = (options.baseUrl ?? DEFAULT_OPENAI_BASE_URL).trim();
    this.baseUrl = validateProviderBaseUrl(rawUrl, true, {
      requireHttpsForRemote: true,
    }).replace(/\/+$/, "");
    this.staticApiKey = options.apiKey?.trim() || undefined;
    this.resolveApiKeyFn = options.resolveApiKey;
    this.hasApiKeyFn = options.hasApiKey;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.organizationId = options.organizationId?.trim() || undefined;
    this.fetchFn = options.fetchImpl ?? fetch;

    this.metadata = Object.freeze({
      id: this.id,
      displayName: this.displayName,
      locality: "cloud",
      costClass: "medium",
      capabilities: Object.freeze({
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsReasoningState: false,
        maxContextTokens: null,
      }),
    });
  }

  private getApiKey(): string | null {
    const resolved = this.resolveApiKeyFn?.()?.trim();
    if (resolved) return resolved;
    return this.staticApiKey ?? null;
  }

  public isConfigured(): boolean {
    if (this.staticApiKey) return true;
    if (this.hasApiKeyFn) return this.hasApiKeyFn();
    return Boolean(this.getApiKey());
  }

  private endpoint(path: string): string {
    const clean = path.startsWith("/") ? path : `/${path}`;
    if (this.baseUrl.endsWith("/v1") && clean.startsWith("/v1/")) {
      return `${this.baseUrl}${clean.slice(3)}`;
    }
    return `${this.baseUrl}${clean}`;
  }

  private composeSignal(signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  }

  private buildHeaders(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    };
    if (this.organizationId) {
      headers["OpenAI-Organization"] = this.organizationId;
    }
    return headers;
  }

  private requireApiKey(model?: string): string {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw createNormalizedProviderError({
        code: "AUTH_FAILED",
        message:
          "OpenAI API key is not configured. Store a key in CredentialVault or set OPENAI_API_KEY.",
        providerId: this.id,
        model,
        retryable: false,
      });
    }
    return apiKey;
  }

  private async handleErrorResponse(res: Response, model?: string): Promise<never> {
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    let bodyText = "";
    try {
      bodyText = await res.text();
    } catch {
      // Ignore body read failure
    }
    let rawDetail = bodyText;
    try {
      const parsed = JSON.parse(bodyText) as { error?: { message?: string } };
      if (parsed.error?.message) {
        rawDetail = parsed.error.message;
      }
    } catch {
      // Non-JSON error body
    }
    // Redact full error text BEFORE slicing so secrets spanning the boundary are never leaked
    const safeDetail = redactText(rawDetail).slice(0, 400);
    const message = `OpenAI API HTTP ${res.status}: ${safeDetail || res.statusText || "request failed"}`;
    const classified = classifyHttpErrorCode(res.status, message);
    throw createNormalizedProviderError({
      code: classified.code,
      message,
      providerId: this.id,
      model,
      httpStatus: res.status,
      retryable: classified.retryable,
      retryAfterMs,
    });
  }

  public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthSnapshot> {
    const checkedAt = new Date().toISOString();
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        providerId: this.id,
        providerKind: "openai",
        state: "UNCONFIGURED",
        available: false,
        latencyMs: null,
        modelsCount: null,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: "OpenAI API key not configured",
        checkedAt,
      };
    }

    const start = Date.now();
    try {
      const models = await this.listAvailableModels(signal);
      return {
        providerId: this.id,
        providerKind: "openai",
        state: "HEALTHY",
        available: true,
        latencyMs: Date.now() - start,
        modelsCount: models.length,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: null,
        checkedAt,
      };
    } catch (error) {
      const norm = normalizeProviderError(error, this.id);
      return {
        providerId: this.id,
        providerKind: "openai",
        state: norm.code === "RATE_LIMITED" ? "RATE_LIMITED" : "UNAVAILABLE",
        available: false,
        latencyMs: Date.now() - start,
        modelsCount: null,
        consecutiveFailures: 1,
        rateLimitedUntil: norm.retryAfterMs
          ? new Date(Date.now() + norm.retryAfterMs).toISOString()
          : null,
        lastError: norm.message,
        checkedAt,
      };
    }
  }

  public async listAvailableModels(signal?: AbortSignal): Promise<ModelCatalogEntry[]> {
    const apiKey = this.requireApiKey();
    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint("/v1/models"), {
        method: "GET",
        headers: this.buildHeaders(apiKey),
        signal: this.composeSignal(signal),
      });
    } catch (error) {
      throw createNormalizedProviderError(normalizeProviderError(error, this.id), error);
    }
    if (!res.ok) {
      await this.handleErrorResponse(res);
    }
    let payload: { data?: Array<{ id?: string }> };
    try {
      payload = (await res.json()) as { data?: Array<{ id?: string }> };
    } catch (error) {
      throw createNormalizedProviderError(normalizeProviderError(error, this.id), error);
    }
    const now = new Date().toISOString();
    return (payload.data ?? [])
      .filter((item): item is { id: string } => typeof item.id === "string" && item.id.length > 0)
      .map((item) => {
        const isEmbedding = /embedding/i.test(item.id);
        const isMiniOrNano = /mini|nano|3\.5/i.test(item.id);
        const isFrontier = !isMiniOrNano && /^(gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4)/i.test(item.id);
        return {
          id: item.id,
          providerId: this.id,
          providerKind: "openai" as const,
          displayName: item.id,
          family: item.id.split("-")[0] ?? "openai",
          qualityTier: isFrontier ? "FRONTIER" : isMiniOrNano ? "STANDARD" : "HIGH",
          speedTier: isMiniOrNano ? "FAST" : "BALANCED",
          privacyClass: "CLOUD_STANDARD" as const,
          isPaid: true,
          capabilities: {
            supportsToolCalling: !isEmbedding,
            supportsStreaming: !isEmbedding,
            supportsStructuredOutput: !isEmbedding,
            supportsReasoning: /^(o[134]|gpt-4\.1|gpt-5)/i.test(item.id) && !isMiniOrNano,
            supportsVision: /gpt-4o|gpt-4\.1|gpt-5/i.test(item.id),
            supportsAudio: /audio/i.test(item.id),
            supportsEmbeddings: isEmbedding,
            contextWindowTokens: null,
            maxOutputTokens: null,
          },
          pricing: {
            currency: "USD" as const,
            inputPerMillionUsd: null,
            outputPerMillionUsd: null,
            source: "live-discovery-unpriced",
            verifiedAt: null,
            verified: false,
          },
          enabled: true,
          deprecated: false,
          source: "LIVE_DISCOVERY" as const,
          updatedAt: now,
        };
      });
  }

  public async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
    const apiKey = this.requireApiKey(request.model);
    const body: Record<string, unknown> = {
      model: request.model,
      messages: serializeOpenAIMessages(request.systemInstruction, request.steps),
      stream: false,
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint("/v1/chat/completions"), {
        method: "POST",
        headers: this.buildHeaders(apiKey),
        body: JSON.stringify(body),
        signal: this.composeSignal(request.signal),
      });
    } catch (error) {
      throw createNormalizedProviderError(
        normalizeProviderError(error, this.id, request.model),
        error,
      );
    }

    if (!res.ok) {
      await this.handleErrorResponse(res, request.model);
    }

    let data: OpenAIChatCompletionResponse;
    try {
      data = (await res.json()) as OpenAIChatCompletionResponse;
    } catch (error) {
      throw createNormalizedProviderError(
        normalizeProviderError(error, this.id, request.model),
        error,
      );
    }

    const choice = data.choices?.[0];
    const outputText = choice?.message?.content ?? "";
    const toolCalls: ProviderToolCallRequest[] = [];
    const outputSteps: AgentProtocolStep[] = [];

    if (outputText.length > 0) {
      outputSteps.push({
        type: "model_output",
        content: [{ type: "text", text: outputText }],
      });
    }

    for (const tc of choice?.message?.tool_calls ?? []) {
      const name = tc.function?.name;
      if (!name) continue;
      const callId = tc.id || crypto.randomUUID();
      const args = parseToolArgsOrThrow(tc.function?.arguments, this.id, request.model, name);
      toolCalls.push({ callId, apiFunctionName: name, rawArguments: args });
      outputSteps.push({ type: "function_call", id: callId, name, arguments: args });
    }

    const usage: TokenUsage = {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      thoughtTokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      totalTokens:
        data.usage?.total_tokens ??
        (data.usage?.prompt_tokens ?? 0) + (data.usage?.completion_tokens ?? 0),
    };

    return {
      interactionId: data.id ?? crypto.randomUUID(),
      status: toolCalls.length > 0 ? "requires_action" : "completed",
      outputText,
      toolCalls,
      outputSteps,
      usage,
    };
  }

  public async streamInteraction(
    request: ProviderTurnRequest,
    onChunk: ProviderStreamCallback,
  ): Promise<ProviderTurnResponse> {
    const apiKey = this.requireApiKey(request.model);
    const body: Record<string, unknown> = {
      model: request.model,
      messages: serializeOpenAIMessages(request.systemInstruction, request.steps),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint("/v1/chat/completions"), {
        method: "POST",
        headers: this.buildHeaders(apiKey),
        body: JSON.stringify(body),
        signal: this.composeSignal(request.signal),
      });
    } catch (error) {
      throw createNormalizedProviderError(
        normalizeProviderError(error, this.id, request.model),
        error,
      );
    }

    if (!res.ok) {
      await this.handleErrorResponse(res, request.model);
    }
    if (!res.body) {
      throw createNormalizedProviderError({
        code: "PROVIDER_UNAVAILABLE",
        message: "OpenAI streaming response body was empty",
        providerId: this.id,
        model: request.model,
        retryable: true,
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let interactionId: string = crypto.randomUUID();
    let outputText = "";
    let finishReason: string | undefined;
    const toolBuilders = new Map<number, { id: string; name: string; argsRaw: string }>();
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0 };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;
      try {
        const event = JSON.parse(dataStr) as {
          id?: string;
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: OpenAIChatCompletionResponse["usage"];
        };
        if (event.id) interactionId = event.id;
        const choice = event.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta;
        if (delta?.content) {
          outputText += delta.content;
          onChunk({ type: "delta", textDelta: delta.content });
        }
        for (const tcDelta of delta?.tool_calls ?? []) {
          const idx = tcDelta.index ?? 0;
          const current = toolBuilders.get(idx) ?? {
            id: tcDelta.id || crypto.randomUUID(),
            name: "",
            argsRaw: "",
          };
          if (tcDelta.id) current.id = tcDelta.id;
          if (tcDelta.function?.name) current.name += tcDelta.function.name;
          if (tcDelta.function?.arguments) current.argsRaw += tcDelta.function.arguments;
          toolBuilders.set(idx, current);
        }
        if (event.usage) {
          usage.inputTokens = event.usage.prompt_tokens ?? usage.inputTokens;
          usage.outputTokens = event.usage.completion_tokens ?? usage.outputTokens;
          usage.thoughtTokens =
            event.usage.completion_tokens_details?.reasoning_tokens ?? usage.thoughtTokens;
          usage.totalTokens = event.usage.total_tokens ?? usage.inputTokens + usage.outputTokens;
          onChunk({ type: "usage", usage: { ...usage } });
        }
      } catch {
        // Skip malformed SSE frame
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const rawLine of lines) {
          processLine(rawLine);
        }
      }
      // Flush trailing UTF-8 bytes and final SSE line lacking a trailing newline
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        for (const rawLine of buffer.split("\n")) {
          processLine(rawLine);
        }
      }
    } catch (error) {
      throw createNormalizedProviderError(
        normalizeProviderError(error, this.id, request.model),
        error,
      );
    } finally {
      reader.releaseLock();
    }

    const toolCalls: ProviderToolCallRequest[] = [];
    const outputSteps: AgentProtocolStep[] = [];
    if (outputText.length > 0) {
      outputSteps.push({ type: "model_output", content: [{ type: "text", text: outputText }] });
    }
    for (const [, builder] of [...toolBuilders.entries()].sort((a, b) => a[0] - b[0])) {
      if (!builder.name) continue;
      const args = parseToolArgsOrThrow(builder.argsRaw, this.id, request.model, builder.name);
      toolCalls.push({ callId: builder.id, apiFunctionName: builder.name, rawArguments: args });
      outputSteps.push({
        type: "function_call",
        id: builder.id,
        name: builder.name,
        arguments: args,
      });
      onChunk({
        type: "tool_call",
        toolCall: { id: builder.id, name: builder.name, arguments: args },
      });
    }

    onChunk({
      type: "done",
      finishReason: finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
    });

    return {
      interactionId,
      status: toolCalls.length > 0 ? "requires_action" : "completed",
      outputText,
      toolCalls,
      outputSteps,
      usage,
    };
  }

  public async generateEmbeddings(
    model: string,
    inputs: string[],
    signal?: AbortSignal,
  ): Promise<number[][]> {
    const apiKey = this.requireApiKey(model);
    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint("/v1/embeddings"), {
        method: "POST",
        headers: this.buildHeaders(apiKey),
        body: JSON.stringify({ model, input: inputs }),
        signal: this.composeSignal(signal),
      });
    } catch (error) {
      throw createNormalizedProviderError(normalizeProviderError(error, this.id, model), error);
    }
    if (!res.ok) {
      await this.handleErrorResponse(res, model);
    }
    let payload: { data?: Array<{ index?: number; embedding?: number[] }> };
    try {
      payload = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
    } catch (error) {
      throw createNormalizedProviderError(normalizeProviderError(error, this.id, model), error);
    }
    return (payload.data ?? [])
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((item) => item.embedding ?? []);
  }
}
