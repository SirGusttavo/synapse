import crypto from "node:crypto";
import { PolicyDeniedError } from "../../../kernel/errors.js";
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
import { serializeOpenAIMessages } from "./openai.provider.js";

/**
 * Official Meta Model API base URL (`https://api.meta.ai/v1`).
 * Note: Replaces legacy `api.llama.com`. Only publicly documented Meta Model API
 * surfaces (`/v1/chat/completions`, `/v1/models`, `/v1/status`) are targeted;
 * consumer-only models (e.g. `muse-wonder-full-1.0`) and private app endpoints
 * are intentionally excluded.
 */
export const DEFAULT_META_BASE_URL = "https://api.meta.ai";

export interface MetaProviderOptions {
  id?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  resolveApiKey?: () => string | null;
  hasApiKey?: () => boolean;
  timeoutMs?: number;
  allowRemote?: boolean;
  /** Explicit opt-in required to invoke Meta `-contributor` variants (which grant training rights). Default: false. */
  allowContributorModels?: boolean;
  fetchImpl?: typeof fetch;
}

interface MetaChatCompletionResponse {
  id?: string;
  choices?: Array<{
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
}

interface MetaStreamDeltaChunk {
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
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

function parseMetaToolArgs(
  raw: string | undefined,
  providerId: string,
  model: string,
  toolName: string,
): Record<string, unknown> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Throw normalized error below
  }
  throw createNormalizedProviderError({
    code: "INVALID_REQUEST",
    message: `Meta Model API returned malformed JSON arguments for tool '${toolName}'`,
    providerId,
    model,
    retryable: false,
  });
}

/**
 * Independent Meta Model API adapter (`https://api.meta.ai/v1`) built over native
 * Node.js `fetch` with zero external SDK dependencies.
 *
 * Security & Governance:
 * - Requires explicit `allowPaidProviders: true` in `AgentGateway` / `ResourceManager`.
 * - Enforces HTTPS for remote endpoints (blocks plaintext API key transmission).
 * - Redacts full error bodies before truncation so secrets never leak.
 * - Disables `-contributor` model variants by default during discovery because
 *   Meta Contributor Mode permits training on submitted prompts/code.
 */
export class MetaProvider implements IAgentProvider {
  public readonly id: string;
  public readonly displayName: string;
  public readonly metadata: ProviderMetadata;

  private readonly baseUrl: string;
  private readonly staticApiKey?: string;
  private readonly resolveApiKeyFn?: () => string | null;
  private readonly hasApiKeyFn?: () => boolean;
  private readonly timeoutMs: number;
  private readonly allowContributorModels: boolean;
  private readonly fetchFn: typeof fetch;

  constructor(options: MetaProviderOptions = {}) {
    this.id = options.id ?? "meta";
    this.displayName = options.displayName ?? "Meta Model API (Muse)";
    const rawUrl = (options.baseUrl ?? DEFAULT_META_BASE_URL).trim();
    const isDefault =
      rawUrl.replace(/\/+$/, "") === DEFAULT_META_BASE_URL ||
      rawUrl.replace(/\/+$/, "") === `${DEFAULT_META_BASE_URL}/v1`;
    const validated = validateProviderBaseUrl(
      rawUrl,
      isDefault ? true : (options.allowRemote ?? true),
      {
        requireHttpsForRemote: true,
      },
    );
    this.baseUrl = validated.replace(/\/v1$/i, "");
    this.staticApiKey = options.apiKey;
    this.resolveApiKeyFn = options.resolveApiKey;
    this.hasApiKeyFn = options.hasApiKey;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.allowContributorModels = options.allowContributorModels ?? false;
    this.fetchFn = options.fetchImpl ?? fetch;

    this.metadata = {
      id: this.id,
      displayName: this.displayName,
      locality: "cloud",
      costClass: "medium",
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsReasoningState: true,
        maxContextTokens: 1_048_576,
      },
    };
  }

  private getApiKey(): string | null {
    const dynamic = this.resolveApiKeyFn?.();
    if (dynamic && dynamic.trim().length > 0) return dynamic.trim();
    if (this.staticApiKey && this.staticApiKey.trim().length > 0) return this.staticApiKey.trim();
    return null;
  }

  public isConfigured(): boolean {
    if (this.staticApiKey && this.staticApiKey.trim().length > 0) return true;
    if (this.hasApiKeyFn) return this.hasApiKeyFn();
    return this.getApiKey() !== null;
  }

  private requireApiKey(model?: string): string {
    const key = this.getApiKey();
    if (!key) {
      throw createNormalizedProviderError({
        code: "AUTH_FAILED",
        message: `Meta Model API key is not configured for provider '${this.id}'. Store it in CredentialVault ('provider.meta.api_key') or set META_MODEL_API_KEY.`,
        providerId: this.id,
        model,
        httpStatus: 401,
        retryable: false,
      });
    }
    return key;
  }

  private endpoint(subPath: string): string {
    return `${this.baseUrl}${subPath}`;
  }

  private buildHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
    return {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...extra,
    };
  }

  private composeSignal(signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  }

  private async handleErrorResponse(res: Response, model?: string): Promise<never> {
    const rawBody = await res.text().catch(() => "");
    const safeBody = redactText(rawBody).slice(0, 400);
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
    const classified = classifyHttpErrorCode(res.status, safeBody);
    throw createNormalizedProviderError({
      code: classified.code,
      message: `Meta Model API HTTP ${res.status}: ${safeBody || res.statusText || "request failed"}`,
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
        providerKind: "meta",
        state: "UNCONFIGURED",
        available: false,
        latencyMs: null,
        modelsCount: 0,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: "Meta Model API key not configured",
        checkedAt,
      };
    }

    const start = Date.now();
    try {
      const res = await this.fetchFn(this.endpoint("/v1/models"), {
        method: "GET",
        headers: this.buildHeaders(apiKey),
        signal: this.composeSignal(signal),
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        const safeText = redactText(await res.text().catch(() => "")).slice(0, 200);
        const classified = classifyHttpErrorCode(res.status, safeText);
        return {
          providerId: this.id,
          providerKind: "meta",
          state:
            classified.code === "RATE_LIMITED"
              ? "RATE_LIMITED"
              : classified.code === "AUTH_FAILED"
                ? "UNCONFIGURED"
                : "UNAVAILABLE",
          available: false,
          latencyMs,
          modelsCount: null,
          consecutiveFailures: 1,
          rateLimitedUntil: retryAfterMs ? new Date(Date.now() + retryAfterMs).toISOString() : null,
          lastError: `HTTP ${res.status}: ${safeText || res.statusText}`,
          checkedAt,
        };
      }
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      return {
        providerId: this.id,
        providerKind: "meta",
        state: "HEALTHY",
        available: true,
        latencyMs,
        modelsCount: Array.isArray(data.data) ? data.data.length : null,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: null,
        checkedAt,
      };
    } catch (error) {
      const norm = normalizeProviderError(error, this.id);
      return {
        providerId: this.id,
        providerKind: "meta",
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
    let payload: { data?: Array<{ id?: string; context_length?: number }> };
    try {
      payload = (await res.json()) as { data?: Array<{ id?: string; context_length?: number }> };
    } catch (error) {
      throw createNormalizedProviderError(normalizeProviderError(error, this.id), error);
    }

    const now = new Date().toISOString();
    return (payload.data ?? [])
      .filter(
        (item): item is { id: string; context_length?: number } =>
          typeof item.id === "string" && item.id.length > 0,
      )
      .map((item) => {
        const lower = item.id.toLowerCase();
        const isContributor = /-contributor$/i.test(lower);
        const isWonder = /^muse-wonder/i.test(lower);
        const isSpark = /^muse-spark/i.test(lower);
        const isEmber = /^muse-ember/i.test(lower);
        const isDocumentedMuse = isWonder || isSpark || isEmber;

        return {
          id: item.id,
          providerId: this.id,
          providerKind: "meta" as const,
          displayName: isContributor ? `${item.id} (Contributor — training opt-in)` : item.id,
          family: isDocumentedMuse ? "muse" : (item.id.split("-")[0] ?? "meta"),
          qualityTier: isWonder ? "FRONTIER" : isSpark ? "HIGH" : "STANDARD",
          speedTier: isEmber ? "FAST" : isWonder ? "THOROUGH" : "BALANCED",
          privacyClass: "CLOUD_STANDARD" as const,
          isPaid: true,
          capabilities: {
            supportsToolCalling: isDocumentedMuse,
            supportsStreaming: isDocumentedMuse,
            supportsStructuredOutput: isDocumentedMuse,
            supportsReasoning: isWonder || isSpark,
            supportsVision: isDocumentedMuse,
            supportsAudio: isDocumentedMuse,
            supportsEmbeddings: false,
            contextWindowTokens:
              typeof item.context_length === "number"
                ? item.context_length
                : isDocumentedMuse
                  ? 1_048_576
                  : null,
            maxOutputTokens: /^muse-ember-1\.1$/i.test(lower) ? 524_288 : null,
          },
          pricing: {
            currency: "USD" as const,
            inputPerMillionUsd: null,
            outputPerMillionUsd: null,
            source: "meta-live-discovery-unpriced",
            verifiedAt: null,
            verified: false,
          },
          // Never auto-enable Contributor variants that grant training rights on user prompts/code
          enabled: !isContributor,
          deprecated: false,
          source: "LIVE_DISCOVERY" as const,
          updatedAt: now,
        };
      });
  }

  private assertModelAllowed(model: string): void {
    if (!this.allowContributorModels && /-contributor$/i.test(model.trim())) {
      throw new PolicyDeniedError(
        `Meta model '${model}' is a Contributor-mode variant that grants training rights on prompts and is blocked by default. Enable allowContributorModels explicitly if authorized.`,
        { details: { providerId: this.id, model } },
      );
    }
  }

  public async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
    this.assertModelAllowed(request.model);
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

    let data: MetaChatCompletionResponse;
    try {
      data = (await res.json()) as MetaChatCompletionResponse;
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
      const args = parseMetaToolArgs(tc.function?.arguments, this.id, request.model, name);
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
    this.assertModelAllowed(request.model);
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
        headers: this.buildHeaders(apiKey, { accept: "text/event-stream" }),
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
      const fallback = await this.generateInteraction(request);
      if (fallback.outputText.length > 0) {
        onChunk({ type: "delta", textDelta: fallback.outputText });
      }
      for (const tc of fallback.toolCalls) {
        onChunk({
          type: "tool_call",
          toolCall: { id: tc.callId, name: tc.apiFunctionName, arguments: tc.rawArguments },
        });
      }
      if (fallback.usage) {
        onChunk({ type: "usage", usage: fallback.usage });
      }
      onChunk({
        type: "done",
        finishReason: fallback.toolCalls.length > 0 ? "tool_calls" : "stop",
      });
      return fallback;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let interactionId: string = crypto.randomUUID();
    let outputText = "";
    let finishReason = "stop";
    const toolBuilders = new Map<number, { id: string; name: string; argsJson: string }>();
    const usage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;
      let parsed: MetaStreamDeltaChunk;
      try {
        parsed = JSON.parse(dataStr) as MetaStreamDeltaChunk;
      } catch {
        return;
      }
      if (parsed.id) interactionId = parsed.id;
      if (parsed.usage) {
        usage.inputTokens = parsed.usage.prompt_tokens ?? usage.inputTokens;
        usage.outputTokens = parsed.usage.completion_tokens ?? usage.outputTokens;
        usage.thoughtTokens =
          parsed.usage.completion_tokens_details?.reasoning_tokens ?? usage.thoughtTokens;
        usage.totalTokens = parsed.usage.total_tokens ?? usage.inputTokens + usage.outputTokens;
        onChunk({ type: "usage", usage: { ...usage } });
      }
      const choice = parsed.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const deltaText = choice.delta?.content;
      if (typeof deltaText === "string" && deltaText.length > 0) {
        outputText += deltaText;
        onChunk({ type: "delta", textDelta: deltaText });
      }
      for (const tcDelta of choice.delta?.tool_calls ?? []) {
        const idx = tcDelta.index ?? 0;
        const existing = toolBuilders.get(idx) ?? {
          id: tcDelta.id ?? crypto.randomUUID(),
          name: "",
          argsJson: "",
        };
        if (tcDelta.id) existing.id = tcDelta.id;
        if (tcDelta.function?.name) existing.name += tcDelta.function.name;
        if (tcDelta.function?.arguments) existing.argsJson += tcDelta.function.arguments;
        toolBuilders.set(idx, existing);
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        for (const line of buffer.split(/\r?\n/)) {
          processLine(line);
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
      const args = parseMetaToolArgs(builder.argsJson, this.id, request.model, builder.name);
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

    onChunk({ type: "done", finishReason });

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
