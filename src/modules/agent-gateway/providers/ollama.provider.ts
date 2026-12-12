import crypto from "node:crypto";
import { AgentProviderError } from "../../../kernel/errors.js";
import type {
  ProviderHealthReport,
  ProviderModelCapabilities,
  ProviderModelInfo,
} from "../../../kernel/stage3-types.js";
import type { ModelCatalogEntry } from "../../../kernel/stage7-types.js";
import { redactText } from "../../security/redactor.js";
import type {
  AgentProtocolStep,
  IAgentProvider,
  ProviderMetadata,
  ProviderToolCallRequest,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../types.js";
import { classifyHttpErrorCode, parseRetryAfterMs } from "./error-normalizer.js";
import { fetchJsonWithTimeout, isLoopbackUrl, validateProviderBaseUrl } from "./local-http.js";

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";

export interface OllamaProviderOptions {
  id?: string;
  displayName?: string;
  baseUrl?: string;
  timeoutMs?: number;
  allowRemote?: boolean;
}

interface OllamaTagModel {
  name?: string;
  model?: string;
  size?: number;
  details?: {
    family?: string;
    parameter_size?: string;
  };
}

interface OllamaTagsResponse {
  models?: OllamaTagModel[];
}

interface OllamaShowResponse {
  capabilities?: string[];
  template?: string;
  model_info?: Record<string, unknown>;
  details?: {
    family?: string;
    parameter_size?: string;
  };
}

interface OllamaChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{
    function: {
      name: string;
      arguments: Record<string, unknown>;
    };
  }>;
}

interface OllamaChatResponse {
  model?: string;
  created_at?: string;
  done?: boolean;
  message?: {
    role?: string;
    content?: string;
    tool_calls?: Array<{
      id?: string;
      function?: {
        name?: string;
        arguments?: Record<string, unknown> | string;
      };
    }>;
  };
  prompt_eval_count?: number;
  eval_count?: number;
}

function extractContextWindow(modelInfo?: Record<string, unknown>): number | null {
  if (!modelInfo) {
    return null;
  }
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith(".context_length") && typeof value === "number" && value > 0) {
      return value;
    }
  }
  return null;
}

function mapStepsToOllamaMessages(
  systemInstruction: string,
  steps: readonly AgentProtocolStep[],
): OllamaChatMessage[] {
  const messages: OllamaChatMessage[] = [];
  if (systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: systemInstruction });
  }

  for (const step of steps) {
    switch (step.type) {
      case "user_input": {
        const text = step.content.map((c) => c.text).join("\n");
        messages.push({ role: "user", content: text });
        break;
      }
      case "model_output": {
        const text = step.content.map((c) => c.text).join("\n");
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant" && !Array.isArray(prev.tool_calls)) {
          prev.content = prev.content ? `${prev.content}\n${text}` : text;
        } else {
          messages.push({ role: "assistant", content: text });
        }
        break;
      }
      case "function_call": {
        const tc = { function: { name: step.name, arguments: step.arguments } };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          prev.tool_calls = [...(prev.tool_calls ?? []), tc];
        } else {
          messages.push({ role: "assistant", content: "", tool_calls: [tc] });
        }
        break;
      }
      case "function_result": {
        messages.push({
          role: "tool",
          content: typeof step.result === "string" ? step.result : JSON.stringify(step.result),
        });
        break;
      }
      default:
        // Ignore provider_state / thought from other providers
        break;
    }
  }

  return messages;
}

/**
 * Local Ollama provider adapter implementing IAgentProvider with verified capability
 * inspection via /api/tags + /api/show and tool-calling chat via /api/chat.
 */
export class OllamaProvider implements IAgentProvider {
  public readonly id: string;
  public readonly displayName: string;
  public readonly baseUrl: string;
  public readonly timeoutMs: number;
  public readonly metadata: ProviderMetadata;

  constructor(options: OllamaProviderOptions = {}) {
    this.id = options.id ?? "ollama";
    this.displayName = options.displayName ?? "Ollama (Local)";
    this.baseUrl = validateProviderBaseUrl(
      options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
      options.allowRemote ?? false,
    );
    this.timeoutMs = options.timeoutMs ?? 60_000;
    const isLocal = isLoopbackUrl(this.baseUrl);
    this.metadata = {
      id: this.id,
      displayName: this.displayName,
      locality: isLocal ? "local" : "hybrid",
      costClass: isLocal ? "free" : "unknown",
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsReasoningState: false,
        maxContextTokens: null,
      },
    };
  }

  public isConfigured(): boolean {
    return this.baseUrl.length > 0;
  }

  public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthReport> {
    const checkedAt = new Date().toISOString();
    try {
      const { data, latencyMs } = await fetchJsonWithTimeout<OllamaTagsResponse>(
        `${this.baseUrl}/api/tags`,
        {
          method: "GET",
          timeoutMs: Math.min(this.timeoutMs, 10_000),
          signal,
          providerId: this.id,
        },
      );
      const count = Array.isArray(data.models) ? data.models.length : 0;
      return {
        providerId: this.id,
        available: true,
        checkedAt,
        latencyMs,
        modelsCount: count,
        error: null,
      };
    } catch (error) {
      return {
        providerId: this.id,
        available: false,
        checkedAt,
        latencyMs: null,
        modelsCount: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async inspectModelCapabilities(
    modelName: string,
    signal?: AbortSignal,
  ): Promise<ProviderModelCapabilities> {
    try {
      const { data } = await fetchJsonWithTimeout<OllamaShowResponse>(`${this.baseUrl}/api/show`, {
        method: "POST",
        body: { name: modelName },
        timeoutMs: Math.min(this.timeoutMs, 8_000),
        signal,
        providerId: this.id,
      });

      const caps = Array.isArray(data.capabilities)
        ? data.capabilities.map((c) => c.toLowerCase())
        : [];
      const templateHasTools =
        typeof data.template === "string" && /\{\{.*tools.*\}\}/i.test(data.template);

      return {
        chat: caps.length === 0 || caps.includes("completion") || caps.includes("chat"),
        streaming: true,
        toolCalling: caps.includes("tools") || templateHasTools,
        structuredOutput: true,
        contextWindow: extractContextWindow(data.model_info),
        multimodal: caps.includes("vision"),
        verified: true,
      };
    } catch {
      return {
        chat: true,
        streaming: true,
        toolCalling: false,
        structuredOutput: false,
        contextWindow: null,
        multimodal: false,
        verified: false,
      };
    }
  }

  public async listModels(signal?: AbortSignal): Promise<ProviderModelInfo[]> {
    const { data } = await fetchJsonWithTimeout<OllamaTagsResponse>(`${this.baseUrl}/api/tags`, {
      method: "GET",
      timeoutMs: Math.min(this.timeoutMs, 10_000),
      signal,
      providerId: this.id,
    });

    const rawModels = Array.isArray(data.models) ? data.models : [];
    const results: ProviderModelInfo[] = [];

    for (const item of rawModels) {
      const id = item.name ?? item.model;
      if (!id) {
        continue;
      }
      const capabilities = await this.inspectModelCapabilities(id, signal);
      results.push({
        id,
        name: id,
        family: item.details?.family ?? null,
        parameterSize: item.details?.parameter_size ?? null,
        sizeBytes: typeof item.size === "number" ? item.size : null,
        capabilities,
      });
    }

    return results;
  }

  public async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
    const messages = mapStepsToOllamaMessages(request.systemInstruction, request.steps);
    const tools =
      request.tools.length > 0
        ? request.tools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }))
        : undefined;

    const { data } = await fetchJsonWithTimeout<OllamaChatResponse>(`${this.baseUrl}/api/chat`, {
      method: "POST",
      body: {
        model: request.model,
        messages,
        stream: false,
        ...(tools ? { tools } : {}),
      },
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      providerId: this.id,
    });

    if (!data?.message) {
      throw new AgentProviderError(
        `Ollama returned malformed response without 'message' field for model '${request.model}'`,
        { details: { providerId: this.id, model: request.model } },
      );
    }

    const outputText = typeof data.message.content === "string" ? data.message.content : "";
    const toolCalls: ProviderToolCallRequest[] = [];
    const outputSteps: AgentProtocolStep[] = [];

    if (outputText.length > 0) {
      outputSteps.push({
        type: "model_output",
        content: [{ type: "text", text: outputText }],
      });
    }

    if (Array.isArray(data.message.tool_calls)) {
      for (const rawCall of data.message.tool_calls) {
        const fnName = rawCall.function?.name;
        if (!fnName) {
          continue;
        }
        let parsedArgs: Record<string, unknown> = {};
        if (typeof rawCall.function?.arguments === "string") {
          try {
            const obj = JSON.parse(rawCall.function.arguments) as unknown;
            if (obj && typeof obj === "object" && !Array.isArray(obj)) {
              parsedArgs = obj as Record<string, unknown>;
            }
          } catch {
            throw new AgentProviderError(
              `Ollama returned invalid JSON arguments for tool '${fnName}'`,
              { details: { providerId: this.id, tool: fnName } },
            );
          }
        } else if (rawCall.function?.arguments && typeof rawCall.function.arguments === "object") {
          parsedArgs = rawCall.function.arguments;
        }

        const callId = rawCall.id ?? `ollama-call-${crypto.randomUUID()}`;
        toolCalls.push({
          callId,
          apiFunctionName: fnName,
          rawArguments: parsedArgs,
        });
        outputSteps.push({
          type: "function_call",
          id: callId,
          name: fnName,
          arguments: parsedArgs,
        });
      }
    }

    if (outputSteps.length === 0) {
      outputSteps.push({
        type: "model_output",
        content: [{ type: "text", text: outputText }],
      });
    }

    const inputTokens = typeof data.prompt_eval_count === "number" ? data.prompt_eval_count : 0;
    const outputTokens = typeof data.eval_count === "number" ? data.eval_count : 0;

    return {
      interactionId: `ollama-${crypto.randomUUID()}`,
      status: toolCalls.length > 0 ? "requires_action" : "completed",
      outputText,
      toolCalls,
      outputSteps,
      usage: {
        inputTokens,
        outputTokens,
        thoughtTokens: 0,
        totalTokens: inputTokens + outputTokens,
      },
    };
  }

  /**
   * Streams chat tokens from Ollama `/api/chat` (`stream: true` NDJSON),
   * emitting chunks via `onDelta` and honouring AbortSignal + timeout cleanly.
   */
  public async streamChat(params: {
    model: string;
    systemInstruction: string;
    prompt: string;
    formatJson?: boolean;
    signal?: AbortSignal;
    onDelta?: (delta: string) => void;
  }): Promise<{
    outputText: string;
    inputTokens: number;
    outputTokens: number;
  }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Stream timed out"));
    }, this.timeoutMs);
    const onExternalAbort = () => controller.abort(params.signal?.reason ?? new Error("Cancelled"));
    if (params.signal) {
      if (params.signal.aborted) {
        clearTimeout(timer);
        throw new AgentProviderError("Ollama streaming request cancelled before start", {
          details: { providerId: this.id, cancelled: true },
        });
      }
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const messages: OllamaChatMessage[] = [];
      if (params.systemInstruction.trim().length > 0) {
        messages.push({ role: "system", content: params.systemInstruction });
      }
      messages.push({ role: "user", content: params.prompt });

      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/x-ndjson" },
        body: JSON.stringify({
          model: params.model,
          messages,
          stream: true,
          ...(params.formatJson ? { format: "json" } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const errBody = redactText(await response.text().catch(() => "")).slice(0, 240);
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const msg = `Ollama streaming error HTTP ${response.status}: ${errBody}`;
        const classified = classifyHttpErrorCode(response.status, msg);
        throw new AgentProviderError(msg, {
          details: {
            providerId: this.id,
            status: response.status,
            httpStatus: response.status,
            normalizedCode: classified.code,
            retryable: classified.retryable,
            retryAfterMs,
            model: params.model,
          },
        });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let outputText = "";
      let inputTokens = 0;
      let outputTokens = 0;

      const processLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (line.length === 0) return;
        try {
          const parsed = JSON.parse(line) as OllamaChatResponse;
          const delta = parsed.message?.content ?? "";
          if (delta.length > 0) {
            outputText += delta;
            params.onDelta?.(delta);
          }
          if (typeof parsed.prompt_eval_count === "number") {
            inputTokens = parsed.prompt_eval_count;
          }
          if (typeof parsed.eval_count === "number") {
            outputTokens = parsed.eval_count;
          }
        } catch {
          // ignore partial/non-JSON heartbeat line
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
        buffer += decoder.decode();
        if (buffer.trim().length > 0) {
          for (const rawLine of buffer.split("\n")) {
            processLine(rawLine);
          }
        }
      } finally {
        reader.releaseLock();
      }

      return { outputText, inputTokens, outputTokens };
    } catch (error) {
      if (error instanceof AgentProviderError) throw error;
      const aborted = controller.signal.aborted;
      const safeErr = redactText(error instanceof Error ? error.message : String(error));
      const normalizedCode = timedOut ? "TIMEOUT" : aborted ? "CANCELLED" : "NETWORK";
      throw new AgentProviderError(
        timedOut
          ? `Ollama stream timed out for model '${params.model}'`
          : aborted
            ? `Ollama stream cancelled for model '${params.model}'`
            : `Ollama stream failed: ${safeErr}`,
        {
          details: {
            providerId: this.id,
            model: params.model,
            timedOut,
            cancelled: aborted && !timedOut,
            normalizedCode,
            retryable: timedOut || !aborted,
          },
          cause: error,
        },
      );
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Generates local dense embeddings via Ollama `/api/embed` (with `/api/embeddings` fallback).
   */
  public async generateEmbeddings(
    model: string,
    inputs: string[],
    signal?: AbortSignal,
  ): Promise<number[][]> {
    if (inputs.length === 0) return [];
    try {
      const { data } = await fetchJsonWithTimeout<{ embeddings?: number[][] }>(
        `${this.baseUrl}/api/embed`,
        {
          method: "POST",
          body: { model, input: inputs },
          timeoutMs: this.timeoutMs,
          signal,
          providerId: this.id,
        },
      );
      if (Array.isArray(data.embeddings) && data.embeddings.length === inputs.length) {
        return data.embeddings;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (
        error instanceof AgentProviderError &&
        (error.details?.timedOut === true || error.details?.aborted === true)
      ) {
        throw error;
      }
      // Fallback to legacy single-prompt `/api/embeddings` for older Ollama servers
    }

    const vectors: number[][] = [];
    for (const prompt of inputs) {
      const { data } = await fetchJsonWithTimeout<{ embedding?: number[] }>(
        `${this.baseUrl}/api/embeddings`,
        {
          method: "POST",
          body: { model, prompt },
          timeoutMs: this.timeoutMs,
          signal,
          providerId: this.id,
        },
      );
      if (!Array.isArray(data.embedding) || data.embedding.length === 0) {
        throw new AgentProviderError(
          `Ollama returned empty embedding vector for model '${model}'`,
          { details: { providerId: this.id, model } },
        );
      }
      vectors.push(data.embedding);
    }
    return vectors;
  }

  public async streamInteraction(
    request: ProviderTurnRequest,
    onChunk: (chunk: import("../../../kernel/stage7-types.js").ProviderStreamChunk) => void,
  ): Promise<ProviderTurnResponse> {
    if (request.tools.length > 0 || request.steps.length > 1) {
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

    const prompt = request.steps
      .filter((s): s is Extract<typeof s, { type: "user_input" }> => s.type === "user_input")
      .flatMap((s) => s.content.map((c) => c.text))
      .join("\n");
    const streamed = await this.streamChat({
      model: request.model,
      systemInstruction: request.systemInstruction,
      prompt,
      signal: request.signal,
      onDelta: (delta) => onChunk({ type: "delta", textDelta: delta }),
    });
    const usage = {
      inputTokens: streamed.inputTokens,
      outputTokens: streamed.outputTokens,
      thoughtTokens: 0,
      totalTokens: streamed.inputTokens + streamed.outputTokens,
    };
    onChunk({ type: "usage", usage });
    onChunk({ type: "done", finishReason: "stop" });
    return {
      interactionId: `ollama-stream-${crypto.randomUUID()}`,
      status: "completed",
      outputText: streamed.outputText,
      toolCalls: [],
      outputSteps: [
        { type: "model_output", content: [{ type: "text", text: streamed.outputText }] },
      ],
      usage,
    };
  }

  public async listAvailableModels(signal?: AbortSignal): Promise<ModelCatalogEntry[]> {
    const models = await this.listModels(signal);
    const isLocal = this.metadata.locality === "local";
    const now = new Date().toISOString();
    return models.map((m) => {
      const lower = m.id.toLowerCase();
      const isEmbed = /embed|bge|nomic-embed|mxbai/.test(lower);
      const isReasoning = /r1|reason|qwq|o1|o3|think/.test(lower);
      return {
        id: m.id,
        providerId: this.id,
        providerKind: "ollama" as const,
        displayName: m.name,
        family: m.family ?? "ollama",
        qualityTier: isReasoning ? "HIGH" : "STANDARD",
        speedTier: isLocal ? "FAST" : "BALANCED",
        privacyClass: isLocal ? ("LOCAL_PRIVATE" as const) : ("CLOUD_STANDARD" as const),
        isPaid: !isLocal,
        capabilities: {
          supportsToolCalling: m.capabilities.toolCalling,
          supportsStreaming: !isEmbed,
          supportsStructuredOutput: m.capabilities.structuredOutput,
          supportsReasoning: isReasoning,
          supportsVision: m.capabilities.multimodal,
          supportsAudio: false,
          supportsEmbeddings: isEmbed,
          contextWindowTokens: m.capabilities.contextWindow ?? 8_192,
          maxOutputTokens: null,
        },
        pricing: isLocal
          ? {
              currency: "USD" as const,
              inputPerMillionUsd: 0,
              outputPerMillionUsd: 0,
              source: "local-ollama-runtime",
              verifiedAt: now,
              verified: true,
            }
          : {
              currency: "USD" as const,
              inputPerMillionUsd: null,
              outputPerMillionUsd: null,
              source: "remote-ollama-unverified",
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
}
