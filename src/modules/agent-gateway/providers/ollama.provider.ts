import crypto from "node:crypto";
import { AgentProviderError } from "../../../kernel/errors.js";
import type {
  ProviderHealthReport,
  ProviderModelCapabilities,
  ProviderModelInfo,
} from "../../../kernel/stage3-types.js";
import type {
  AgentProtocolStep,
  IAgentProvider,
  ProviderMetadata,
  ProviderToolCallRequest,
  ProviderTurnRequest,
  ProviderTurnResponse,
} from "../types.js";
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
        messages.push({ role: "assistant", content: text });
        break;
      }
      case "function_call": {
        messages.push({
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: step.name, arguments: step.arguments } }],
        });
        break;
      }
      case "function_result": {
        messages.push({
          role: "tool",
          content: JSON.stringify(step.result),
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

    if (outputText.length > 0 || outputSteps.length === 0) {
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
}
