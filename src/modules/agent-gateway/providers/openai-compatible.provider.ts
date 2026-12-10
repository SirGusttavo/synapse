import crypto from "node:crypto";
import { AgentProviderError } from "../../../kernel/errors.js";
import type { ProviderHealthReport, ProviderModelInfo } from "../../../kernel/stage3-types.js";
import type {
  AgentProtocolStep,
  IAgentProvider,
  ProviderMetadata,
  ProviderToolCallRequest,
  ProviderTurnRequest,
  ProviderTurnResponse,
  TokenUsage,
} from "../types.js";
import { fetchJsonWithTimeout, isLoopbackUrl, validateProviderBaseUrl } from "./local-http.js";

export interface OpenAICompatibleProviderOptions {
  id: string;
  displayName?: string;
  baseUrl: string;
  timeoutMs?: number;
  allowRemote?: boolean;
  resolveApiKey?: () => string | null;
}

interface OpenAiModelsResponse {
  data?: Array<{
    id?: string;
    owned_by?: string;
  }>;
}

interface OpenAiChatResponse {
  id?: string;
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

function mapStepsToOpenAiMessages(
  systemInstruction: string,
  steps: readonly AgentProtocolStep[],
): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (systemInstruction.trim().length > 0) {
    messages.push({ role: "system", content: systemInstruction });
  }

  for (const step of steps) {
    switch (step.type) {
      case "user_input":
        messages.push({ role: "user", content: step.content.map((c) => c.text).join("\n") });
        break;
      case "model_output":
        messages.push({ role: "assistant", content: step.content.map((c) => c.text).join("\n") });
        break;
      case "function_call":
        messages.push({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: step.id,
              type: "function",
              function: {
                name: step.name,
                arguments: JSON.stringify(step.arguments),
              },
            },
          ],
        });
        break;
      case "function_result":
        messages.push({
          role: "tool",
          tool_call_id: step.call_id,
          content: JSON.stringify(step.result),
        });
        break;
      default:
        break;
    }
  }

  return messages;
}

/**
 * Local OpenAI-compatible HTTP provider adapter (LM Studio, llama.cpp server, vLLM, LocalAI).
 * Never fabricates unverified context limits or capabilities.
 */
export class OpenAICompatibleProvider implements IAgentProvider {
  public readonly id: string;
  public readonly displayName: string;
  public readonly baseUrl: string;
  public readonly timeoutMs: number;
  public readonly metadata: ProviderMetadata;
  private readonly resolveApiKey?: () => string | null;

  constructor(options: OpenAICompatibleProviderOptions) {
    this.id = options.id;
    this.displayName = options.displayName ?? `OpenAI-Compatible (${options.id})`;
    this.baseUrl = validateProviderBaseUrl(options.baseUrl, options.allowRemote ?? false);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.resolveApiKey = options.resolveApiKey;

    const isLocal = isLoopbackUrl(this.baseUrl);
    this.metadata = {
      id: this.id,
      displayName: this.displayName,
      locality: isLocal ? "local" : "cloud",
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

  private buildHeaders(): Record<string, string> {
    const apiKey = this.resolveApiKey?.();
    if (apiKey && apiKey.trim().length > 0) {
      return { Authorization: `Bearer ${apiKey.trim()}` };
    }
    return {};
  }

  private endpoint(suffix: string): string {
    if (this.baseUrl.endsWith("/v1")) {
      return `${this.baseUrl}${suffix}`;
    }
    return `${this.baseUrl}/v1${suffix}`;
  }

  public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthReport> {
    const checkedAt = new Date().toISOString();
    try {
      const { data, latencyMs } = await fetchJsonWithTimeout<OpenAiModelsResponse>(
        this.endpoint("/models"),
        {
          method: "GET",
          headers: this.buildHeaders(),
          timeoutMs: Math.min(this.timeoutMs, 10_000),
          signal,
          providerId: this.id,
        },
      );
      const count = Array.isArray(data.data) ? data.data.length : 0;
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

  public async listModels(signal?: AbortSignal): Promise<ProviderModelInfo[]> {
    const { data } = await fetchJsonWithTimeout<OpenAiModelsResponse>(this.endpoint("/models"), {
      method: "GET",
      headers: this.buildHeaders(),
      timeoutMs: Math.min(this.timeoutMs, 10_000),
      signal,
      providerId: this.id,
    });

    const items = Array.isArray(data.data) ? data.data : [];
    return items
      .filter(
        (m): m is { id: string; owned_by?: string } => typeof m.id === "string" && m.id.length > 0,
      )
      .map((m) => ({
        id: m.id,
        name: m.id,
        family: m.owned_by ?? null,
        parameterSize: null,
        sizeBytes: null,
        // /v1/models does not report exact tool-calling or context-window metadata; report honestly as unverified
        capabilities: {
          chat: true,
          streaming: true,
          toolCalling: false,
          structuredOutput: false,
          contextWindow: null,
          multimodal: false,
          verified: false,
        },
      }));
  }

  public async generateInteraction(request: ProviderTurnRequest): Promise<ProviderTurnResponse> {
    const messages = mapStepsToOpenAiMessages(request.systemInstruction, request.steps);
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

    const { data } = await fetchJsonWithTimeout<OpenAiChatResponse>(
      this.endpoint("/chat/completions"),
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: {
          model: request.model,
          messages,
          stream: false,
          ...(tools ? { tools } : {}),
        },
        timeoutMs: this.timeoutMs,
        signal: request.signal,
        providerId: this.id,
      },
    );

    const message = data.choices?.[0]?.message;
    if (!message) {
      throw new AgentProviderError(
        `OpenAI-compatible provider '${this.id}' returned malformed response without choices[0].message`,
        { details: { providerId: this.id, model: request.model } },
      );
    }

    const outputText = typeof message.content === "string" ? message.content : "";
    const toolCalls: ProviderToolCallRequest[] = [];
    const outputSteps: AgentProtocolStep[] = [];

    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        const fnName = tc.function?.name;
        if (!fnName) {
          continue;
        }
        let parsedArgs: Record<string, unknown> = {};
        if (typeof tc.function?.arguments === "string" && tc.function.arguments.trim().length > 0) {
          try {
            const parsed = JSON.parse(tc.function.arguments) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedArgs = parsed as Record<string, unknown>;
            }
          } catch {
            throw new AgentProviderError(
              `OpenAI-compatible provider '${this.id}' returned invalid JSON tool arguments for '${fnName}'`,
              { details: { providerId: this.id, tool: fnName } },
            );
          }
        }
        const callId = tc.id ?? `oai-call-${crypto.randomUUID()}`;
        toolCalls.push({ callId, apiFunctionName: fnName, rawArguments: parsedArgs });
        outputSteps.push({
          type: "function_call",
          id: callId,
          name: fnName,
          arguments: parsedArgs,
        });
      }
    }

    if (outputText.length > 0 || outputSteps.length === 0) {
      outputSteps.push({
        type: "model_output",
        content: [{ type: "text", text: outputText }],
      });
    }

    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    const totalTokens = data.usage?.total_tokens ?? inputTokens + outputTokens;

    return {
      interactionId: data.id ?? `oai-${crypto.randomUUID()}`,
      status: toolCalls.length > 0 ? "requires_action" : "completed",
      outputText,
      toolCalls,
      outputSteps,
      usage: {
        inputTokens,
        outputTokens,
        thoughtTokens: 0,
        totalTokens,
      },
    };
  }

  public async streamChat(params: {
    model: string;
    systemInstruction: string;
    prompt: string;
    signal?: AbortSignal;
    onDelta?: (delta: string) => void;
  }): Promise<{ outputText: string; inputTokens: number; outputTokens: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Stream timed out")), this.timeoutMs);
    const onExternalAbort = () => controller.abort(params.signal?.reason ?? new Error("Cancelled"));
    if (params.signal) {
      if (params.signal.aborted) {
        clearTimeout(timer);
        throw new AgentProviderError("OpenAI-compatible stream cancelled before start", {
          details: { providerId: this.id, cancelled: true },
        });
      }
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const apiKey = this.resolveApiKey?.();
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
      };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const messages: Array<Record<string, unknown>> = [];
      if (params.systemInstruction.trim().length > 0) {
        messages.push({ role: "system", content: params.systemInstruction });
      }
      messages.push({ role: "user", content: params.prompt });

      const response = await fetch(this.endpoint("/v1/chat/completions"), {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: params.model,
          messages,
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const errBody = await response.text().catch(() => "");
        throw new AgentProviderError(
          `OpenAI-compatible streaming HTTP ${response.status}: ${errBody.slice(0, 240)}`,
          { details: { providerId: this.id, status: response.status, model: params.model } },
        );
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let outputText = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            if (payload && payload !== "[DONE]") {
              try {
                const parsed = JSON.parse(payload) as {
                  choices?: Array<{ delta?: { content?: string } }>;
                };
                const delta = parsed.choices?.[0]?.delta?.content ?? "";
                if (delta.length > 0) {
                  outputText += delta;
                  params.onDelta?.(delta);
                }
              } catch {
                // ignore malformed SSE chunk
              }
            }
          }
          nl = buffer.indexOf("\n");
        }
      }

      return {
        outputText,
        inputTokens: Math.ceil((params.systemInstruction.length + params.prompt.length) / 4),
        outputTokens: Math.ceil(outputText.length / 4),
      };
    } catch (error) {
      if (error instanceof AgentProviderError) throw error;
      const aborted = controller.signal.aborted;
      throw new AgentProviderError(
        aborted
          ? `OpenAI-compatible stream cancelled or timed out for model '${params.model}'`
          : `OpenAI-compatible stream failed: ${error instanceof Error ? error.message : String(error)}`,
        { details: { providerId: this.id, model: params.model, cancelled: aborted }, cause: error },
      );
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  public async generateEmbeddings(
    model: string,
    inputs: string[],
    signal?: AbortSignal,
  ): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const apiKey = this.resolveApiKey?.();
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const { data } = await fetchJsonWithTimeout<{
      data?: Array<{ embedding?: number[]; index?: number }>;
    }>(this.endpoint("/v1/embeddings"), {
      method: "POST",
      headers,
      body: { model, input: inputs },
      timeoutMs: this.timeoutMs,
      signal,
      providerId: this.id,
    });

    const items = Array.isArray(data.data) ? [...data.data] : [];
    items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = items
      .map((item) => item.embedding)
      .filter((v): v is number[] => Array.isArray(v) && v.length > 0);
    if (vectors.length !== inputs.length) {
      throw new AgentProviderError(
        `OpenAI-compatible provider '${this.id}' returned ${vectors.length} embeddings for ${inputs.length} inputs`,
        { details: { providerId: this.id, model } },
      );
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
    const usage: TokenUsage = {
      inputTokens: streamed.inputTokens,
      outputTokens: streamed.outputTokens,
      thoughtTokens: 0,
      totalTokens: streamed.inputTokens + streamed.outputTokens,
    };
    onChunk({ type: "usage", usage });
    onChunk({ type: "done", finishReason: "stop" });
    return {
      interactionId: `oai-compat-stream-${crypto.randomUUID()}`,
      status: "completed",
      outputText: streamed.outputText,
      toolCalls: [],
      outputSteps: [
        { type: "model_output", content: [{ type: "text", text: streamed.outputText }] },
      ],
      usage,
    };
  }
}
