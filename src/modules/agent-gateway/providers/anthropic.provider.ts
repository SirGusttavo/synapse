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

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const ANTHROPIC_API_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4_096;

export interface AnthropicProviderOptions {
  id?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  resolveApiKey?: () => string | null;
  hasApiKey?: () => boolean;
  timeoutMs?: number;
  defaultMaxTokens?: number;
  /** Optional fetch implementation for deterministic contract testing without live network calls. */
  fetchImpl?: typeof fetch;
}

interface AnthropicContentBlock {
  type: "text" | "tool_use" | "thinking";
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicMessageResponse {
  id?: string;
  stop_reason?: string | null;
  content?: AnthropicContentBlock[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
  error?: { type?: string; message?: string };
}

/**
 * Serializes SYNAPSE protocol steps into valid Anthropic Messages API payloads,
 * strictly coalescing consecutive same-role turns (`model_output` + `function_call` ->
 * one `assistant` content array; `user_input` + `function_result` -> one `user` content array)
 * so multi-tool and text+tool turns satisfy Anthropic's alternating-role wire requirement.
 */
export function serializeAnthropicMessages(
  steps: readonly AgentProtocolStep[],
): Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> {
  const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> =
    [];

  const pushBlock = (role: "user" | "assistant", block: Record<string, unknown>) => {
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(block);
    } else {
      messages.push({ role, content: [block] });
    }
  };

  for (const step of steps) {
    if (step.type === "user_input") {
      const text = step.content.map((b) => b.text).join("\n");
      pushBlock("user", { type: "text", text });
    } else if (step.type === "model_output") {
      const text = step.content.map((b) => b.text).join("\n");
      pushBlock("assistant", { type: "text", text });
    } else if (step.type === "function_call") {
      pushBlock("assistant", {
        type: "tool_use",
        id: step.id,
        name: step.name,
        input: step.arguments,
      });
    } else if (step.type === "function_result") {
      pushBlock("user", {
        type: "tool_result",
        tool_use_id: step.call_id,
        content: typeof step.result === "string" ? step.result : JSON.stringify(step.result),
        is_error: step.is_error ?? false,
      });
    }
  }

  return messages;
}

/**
 * Official Anthropic Messages API provider (`POST /v1/messages`, SSE streaming,
 * tool calling, `GET /v1/models`, and `Retry-After` normalization).
 * Uses native Node.js `fetch` (zero extra runtime dependencies).
 */
export class AnthropicProvider implements IAgentProvider {
  public readonly id: string;
  public readonly displayName: string;
  public readonly metadata: ProviderMetadata;

  private readonly baseUrl: string;
  private readonly staticApiKey?: string;
  private readonly resolveApiKeyFn?: () => string | null;
  private readonly hasApiKeyFn?: () => boolean;
  private readonly timeoutMs: number;
  private readonly defaultMaxTokens: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: AnthropicProviderOptions = {}) {
    this.id = options.id ?? "anthropic";
    this.displayName = options.displayName ?? "Anthropic Claude (Messages API)";
    const rawUrl = (options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL).trim();
    this.baseUrl = validateProviderBaseUrl(rawUrl, true, {
      requireHttpsForRemote: true,
    }).replace(/\/+$/, "");
    this.staticApiKey = options.apiKey?.trim() || undefined;
    this.resolveApiKeyFn = options.resolveApiKey;
    this.hasApiKeyFn = options.hasApiKey;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.defaultMaxTokens = options.defaultMaxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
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
    return {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_API_VERSION,
    };
  }

  private requireApiKey(model?: string): string {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw createNormalizedProviderError({
        code: "AUTH_FAILED",
        message:
          "Anthropic API key is not configured. Store a key in CredentialVault or set ANTHROPIC_API_KEY.",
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
      // Ignore body failure
    }
    let rawDetail = bodyText;
    try {
      const parsed = JSON.parse(bodyText) as { error?: { message?: string } };
      if (parsed.error?.message) {
        rawDetail = parsed.error.message;
      }
    } catch {
      // Plain text error body
    }
    // Redact BEFORE slicing so secrets crossing the 400-char boundary are never leaked
    const safeDetail = redactText(rawDetail).slice(0, 400);
    const message = `Anthropic API HTTP ${res.status}: ${safeDetail || res.statusText || "request failed"}`;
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
        providerKind: "anthropic",
        state: "UNCONFIGURED",
        available: false,
        latencyMs: null,
        modelsCount: null,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: "Anthropic API key not configured",
        checkedAt,
      };
    }

    const start = Date.now();
    try {
      const models = await this.listAvailableModels(signal);
      return {
        providerId: this.id,
        providerKind: "anthropic",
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
        providerKind: "anthropic",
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
    let payload: { data?: Array<{ id?: string; display_name?: string }> };
    try {
      payload = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
    } catch (error) {
      throw createNormalizedProviderError(normalizeProviderError(error, this.id), error);
    }
    const now = new Date().toISOString();
    return (payload.data ?? [])
      .filter((item): item is { id: string; display_name?: string } => typeof item.id === "string")
      .map((item) => ({
        id: item.id,
        providerId: this.id,
        providerKind: "anthropic" as const,
        displayName: item.display_name ?? item.id,
        family: "claude",
        qualityTier: /opus|sonnet/i.test(item.id) ? "FRONTIER" : "HIGH",
        speedTier: /haiku/i.test(item.id) ? "FAST" : "BALANCED",
        privacyClass: "CLOUD_STANDARD" as const,
        isPaid: true,
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsStructuredOutput: true,
          supportsReasoning: /3-7|sonnet-4|opus-4/i.test(item.id),
          supportsVision: true,
          supportsAudio: false,
          supportsEmbeddings: false,
          contextWindowTokens: 200_000,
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
      }));
  }

  public async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
    const apiKey = this.requireApiKey(request.model);
    const maxTokens =
      typeof request.providerOptions?.maxTokens === "number"
        ? request.providerOptions.maxTokens
        : this.defaultMaxTokens;

    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: maxTokens,
      messages: serializeAnthropicMessages(request.steps),
      stream: false,
    };
    if (request.systemInstruction.trim().length > 0) {
      body.system = request.systemInstruction;
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint("/v1/messages"), {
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

    let data: AnthropicMessageResponse;
    try {
      data = (await res.json()) as AnthropicMessageResponse;
    } catch (error) {
      throw createNormalizedProviderError(
        normalizeProviderError(error, this.id, request.model),
        error,
      );
    }

    const textParts: string[] = [];
    const toolCalls: ProviderToolCallRequest[] = [];
    const outputSteps: AgentProtocolStep[] = [];

    for (const block of data.content ?? []) {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
        outputSteps.push({ type: "model_output", content: [{ type: "text", text: block.text }] });
      } else if (block.type === "tool_use" && block.name) {
        const callId = block.id || crypto.randomUUID();
        const args = block.input ?? {};
        toolCalls.push({ callId, apiFunctionName: block.name, rawArguments: args });
        outputSteps.push({ type: "function_call", id: callId, name: block.name, arguments: args });
      }
    }

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    const usage: TokenUsage = {
      inputTokens,
      outputTokens,
      thoughtTokens: 0,
      totalTokens: inputTokens + outputTokens,
    };

    return {
      interactionId: data.id ?? crypto.randomUUID(),
      status: toolCalls.length > 0 ? "requires_action" : "completed",
      outputText: textParts.join("\n"),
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
    const maxTokens =
      typeof request.providerOptions?.maxTokens === "number"
        ? request.providerOptions.maxTokens
        : this.defaultMaxTokens;

    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: maxTokens,
      messages: serializeAnthropicMessages(request.steps),
      stream: true,
    };
    if (request.systemInstruction.trim().length > 0) {
      body.system = request.systemInstruction;
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint("/v1/messages"), {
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
        message: "Anthropic streaming response body was empty",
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
    let stopReason: string | undefined;
    const toolBuilders = new Map<number, { id: string; name: string; argsRaw: string }>();
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 0 };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr) return;

      let event: {
        type?: string;
        index?: number;
        error?: { type?: string; message?: string };
        message?: { id?: string; usage?: { input_tokens?: number } };
        content_block?: { type?: string; id?: string; name?: string };
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
        usage?: { output_tokens?: number };
      };
      try {
        event = JSON.parse(dataStr);
      } catch {
        return;
      }

      // Anthropic delivers mid-stream overloaded/rate-limit errors as HTTP 200 SSE `error` frames
      if (event.type === "error") {
        const errType = event.error?.type ?? "api_error";
        const errMsg = redactText(event.error?.message ?? "Anthropic stream error").slice(0, 400);
        const isRateLimit = /rate_limit/i.test(errType);
        const isOverloaded = /overloaded|api_error/i.test(errType);
        throw createNormalizedProviderError({
          code: isRateLimit
            ? "RATE_LIMITED"
            : isOverloaded
              ? "PROVIDER_UNAVAILABLE"
              : "INVALID_REQUEST",
          message: `Anthropic stream error (${errType}): ${errMsg}`,
          providerId: this.id,
          model: request.model,
          retryable: isRateLimit || isOverloaded,
        });
      }

      if (event.type === "message_start" && event.message) {
        if (event.message.id) interactionId = event.message.id;
        if (event.message.usage?.input_tokens !== undefined) {
          usage.inputTokens = event.message.usage.input_tokens;
        }
      } else if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        toolBuilders.set(event.index ?? 0, {
          id: event.content_block.id || crypto.randomUUID(),
          name: event.content_block.name ?? "",
          argsRaw: "",
        });
      } else if (event.type === "content_block_delta" && event.delta) {
        if (event.delta.type === "text_delta" && event.delta.text) {
          outputText += event.delta.text;
          onChunk({ type: "delta", textDelta: event.delta.text });
        } else if (
          event.delta.type === "input_json_delta" &&
          event.delta.partial_json !== undefined
        ) {
          const builder = toolBuilders.get(event.index ?? 0);
          if (builder) {
            builder.argsRaw += event.delta.partial_json;
          }
        }
      } else if (event.type === "message_delta") {
        if (event.delta?.stop_reason) {
          stopReason = event.delta.stop_reason;
        }
        if (event.usage?.output_tokens !== undefined) {
          usage.outputTokens = event.usage.output_tokens;
          usage.totalTokens = usage.inputTokens + usage.outputTokens;
          onChunk({ type: "usage", usage: { ...usage } });
        }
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
      // Flush trailing multi-byte UTF-8 and final SSE frame without trailing newline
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

    usage.totalTokens = usage.inputTokens + usage.outputTokens;

    const toolCalls: ProviderToolCallRequest[] = [];
    const outputSteps: AgentProtocolStep[] = [];
    if (outputText.length > 0) {
      outputSteps.push({ type: "model_output", content: [{ type: "text", text: outputText }] });
    }
    for (const [, builder] of [...toolBuilders.entries()].sort((a, b) => a[0] - b[0])) {
      if (!builder.name) continue;
      let args: Record<string, unknown> = {};
      if (builder.argsRaw.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(builder.argsRaw);
        } catch {
          throw createNormalizedProviderError({
            code: "INVALID_REQUEST",
            message: `Anthropic returned malformed JSON arguments for tool '${builder.name}'`,
            providerId: this.id,
            model: request.model,
            retryable: false,
          });
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw createNormalizedProviderError({
            code: "INVALID_REQUEST",
            message: `Anthropic returned non-object JSON arguments for tool '${builder.name}'`,
            providerId: this.id,
            model: request.model,
            retryable: false,
          });
        }
        args = parsed as Record<string, unknown>;
      }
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
      finishReason: stopReason ?? (toolCalls.length > 0 ? "tool_use" : "end_turn"),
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
}
