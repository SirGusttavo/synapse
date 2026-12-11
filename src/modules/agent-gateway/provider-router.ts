import crypto from "node:crypto";
import type { z } from "zod";
import { RouterError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { ProviderConfigRecord, ProviderModelInfo } from "../../kernel/stage3-types.js";
import type {
  ModelPerformanceSummary,
  ModelRouteDecision,
  ModelRouteRuleRecord,
  ModelTaskProfile,
  ModelTelemetryRecord,
} from "../../kernel/stage5-types.js";
import type { SqliteIntelligenceRepository } from "../../storage/index.js";
import { redactText } from "../security/redactor.js";
import type { AgentGateway } from "./gateway.js";
import type { ProviderManager } from "./provider-manager.js";
import { OllamaProvider } from "./providers/ollama.provider.js";
import { OpenAICompatibleProvider } from "./providers/openai-compatible.provider.js";
import type { IAgentProvider } from "./types.js";

export const ALL_MODEL_TASK_PROFILES: readonly ModelTaskProfile[] = [
  "CLASSIFICATION",
  "STRUCTURED_EXTRACTION",
  "SUMMARIZATION",
  "COMPLEX_PLANNING",
  "CODE_ANALYSIS",
  "EXERCISE_GENERATION",
  "DEEP_RESEARCH",
  "EMBEDDINGS",
];

function defaultRuleForProfile(profile: ModelTaskProfile): ModelRouteRuleRecord {
  const now = new Date(0).toISOString();
  switch (profile) {
    case "CLASSIFICATION":
      return {
        profile,
        preferredProviderId: null,
        preferredModel: null,
        fallbackProviderIds: [],
        requireStructuredOutput: true,
        requireToolCalling: false,
        requireStreaming: false,
        requireEmbeddings: false,
        minContextTokens: 2_048,
        maxLatencyMs: 15_000,
        updatedAt: now,
      };
    case "STRUCTURED_EXTRACTION":
      return {
        profile,
        preferredProviderId: null,
        preferredModel: null,
        fallbackProviderIds: [],
        requireStructuredOutput: true,
        requireToolCalling: false,
        requireStreaming: false,
        requireEmbeddings: false,
        minContextTokens: 4_096,
        maxLatencyMs: 30_000,
        updatedAt: now,
      };
    case "COMPLEX_PLANNING":
      return {
        profile,
        preferredProviderId: null,
        preferredModel: null,
        fallbackProviderIds: [],
        requireStructuredOutput: true,
        requireToolCalling: false,
        requireStreaming: true,
        requireEmbeddings: false,
        minContextTokens: 8_192,
        maxLatencyMs: 45_000,
        updatedAt: now,
      };
    case "CODE_ANALYSIS":
      return {
        profile,
        preferredProviderId: null,
        preferredModel: null,
        fallbackProviderIds: [],
        requireStructuredOutput: false,
        requireToolCalling: false,
        requireStreaming: true,
        requireEmbeddings: false,
        minContextTokens: 8_192,
        maxLatencyMs: 45_000,
        updatedAt: now,
      };
    case "EMBEDDINGS":
      return {
        profile,
        preferredProviderId: null,
        preferredModel: null,
        fallbackProviderIds: [],
        requireStructuredOutput: false,
        requireToolCalling: false,
        requireStreaming: false,
        requireEmbeddings: true,
        minContextTokens: null,
        maxLatencyMs: 15_000,
        updatedAt: now,
      };
    default:
      return {
        profile,
        preferredProviderId: null,
        preferredModel: null,
        fallbackProviderIds: [],
        requireStructuredOutput: false,
        requireToolCalling: false,
        requireStreaming: true,
        requireEmbeddings: false,
        minContextTokens: 4_096,
        maxLatencyMs: 35_000,
        updatedAt: now,
      };
  }
}

export function extractJsonFromLlmOutput(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new RouterError("Model returned empty output when JSON was expected");
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as unknown;
      } catch {
        // fall through to array check
      }
    }
    const arrStart = candidate.indexOf("[");
    const arrEnd = candidate.lastIndexOf("]");
    if (arrStart >= 0 && arrEnd > arrStart) {
      try {
        return JSON.parse(candidate.slice(arrStart, arrEnd + 1)) as unknown;
      } catch {
        // fall through
      }
    }
    throw new RouterError("Model output did not contain valid JSON");
  }
}

export interface ProviderRouterUsageEvent {
  providerId: string;
  model: string;
  workId: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** 0 for local free models; null when unknown (cloud provider without pricing data — never fabricated). */
  estimatedCostUsd: number | null;
}

export interface ProviderRouterOptions {
  providerManager: ProviderManager;
  gateway: AgentGateway;
  intelligenceRepository?: SqliteIntelligenceRepository;
  eventBus?: SynapseEventBus;
  allowPaidProviders?: () => boolean;
  onUsageRecorded?: (event: ProviderRouterUsageEvent) => void;
}

export interface RouteInvocationInput {
  profile: ModelTaskProfile;
  systemInstruction: string;
  prompt: string;
  workId?: string | null;
  providerId?: string;
  model?: string;
  formatJson?: boolean;
  maxContextChars?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface RouteInvocationResult {
  decision: ModelRouteDecision;
  outputText: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  streamId: string;
}

/**
 * Capability-aware local-first model router.
 * Selects the best eligible local model for each task profile, supports deterministic fallback
 * between local providers, records real model telemetry, supports streaming + cancellation,
 * and NEVER performs silent fallback to paid APIs (`allowPaidProviders = false` by default).
 */
export class ProviderRouter {
  private readonly providerManager: ProviderManager;
  private readonly gateway: AgentGateway;
  private readonly intelligenceRepo?: SqliteIntelligenceRepository;
  private readonly eventBus?: SynapseEventBus;
  private readonly allowPaidProvidersFn: () => boolean;
  private readonly onUsageRecorded?: (event: ProviderRouterUsageEvent) => void;
  private readonly activeStreams = new Map<string, AbortController>();
  private readonly modelCache = new Map<
    string,
    { fetchedAt: number; models: ProviderModelInfo[] }
  >();

  constructor(options: ProviderRouterOptions) {
    this.providerManager = options.providerManager;
    this.gateway = options.gateway;
    this.intelligenceRepo = options.intelligenceRepository;
    this.eventBus = options.eventBus;
    this.allowPaidProvidersFn = options.allowPaidProviders ?? (() => false);
    this.onUsageRecorded = options.onUsageRecorded;
  }

  public cancelAllStreams(reason = "Runtime shutting down"): number {
    let count = 0;
    for (const [id, controller] of this.activeStreams.entries()) {
      controller.abort(new Error(reason));
      this.activeStreams.delete(id);
      count += 1;
    }
    return count;
  }

  public isPaidAllowed(): boolean {
    return this.allowPaidProvidersFn();
  }

  public listRouteRules(): ModelRouteRuleRecord[] {
    const persisted = new Map(
      (this.intelligenceRepo?.listRouteRules() ?? []).map((r) => [r.profile, r]),
    );
    return ALL_MODEL_TASK_PROFILES.map((p) => persisted.get(p) ?? defaultRuleForProfile(p));
  }

  public getRouteRule(profile: ModelTaskProfile): ModelRouteRuleRecord {
    return this.intelligenceRepo?.getRouteRule(profile) ?? defaultRuleForProfile(profile);
  }

  public saveRouteRule(
    profile: ModelTaskProfile,
    patch: Partial<Omit<ModelRouteRuleRecord, "profile" | "updatedAt">>,
  ): ModelRouteRuleRecord {
    const current = this.getRouteRule(profile);
    const updated: ModelRouteRuleRecord = {
      ...current,
      ...patch,
      profile,
      updatedAt: new Date().toISOString(),
    };
    this.intelligenceRepo?.upsertRouteRule(updated);
    return updated;
  }

  public cancelStream(streamId: string): boolean {
    const controller = this.activeStreams.get(streamId);
    if (!controller) return false;
    controller.abort(new Error("Cancelled by user"));
    this.activeStreams.delete(streamId);
    return true;
  }

  public listActiveStreamIds(): string[] {
    return [...this.activeStreams.keys()];
  }

  public getPerformanceSummary(): ModelPerformanceSummary[] {
    return this.intelligenceRepo?.summarizePerformance() ?? [];
  }

  public listTelemetry(filter?: {
    profile?: ModelTaskProfile;
    workId?: string;
    limit?: number;
  }): ModelTelemetryRecord[] {
    return this.intelligenceRepo?.listTelemetry(filter) ?? [];
  }

  private isPaidProvider(cfg: ProviderConfigRecord, live: IAgentProvider | undefined): boolean {
    if (
      cfg.type === "gemini" ||
      cfg.type === "openai" ||
      cfg.type === "anthropic" ||
      cfg.type === "meta"
    ) {
      return true;
    }
    if (live && (live.metadata.locality !== "local" || live.metadata.costClass !== "free")) {
      return true;
    }
    if (cfg.metadata.costClass === "paid" || cfg.metadata.costClass === "metered") return true;
    return false;
  }

  private async getCachedModels(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<ProviderModelInfo[]> {
    const cached = this.modelCache.get(providerId);
    if (cached && Date.now() - cached.fetchedAt < 15_000) {
      return cached.models;
    }
    try {
      const models = await this.providerManager.listModels(providerId, signal);
      this.modelCache.set(providerId, { fetchedAt: Date.now(), models });
      return models;
    } catch {
      return [];
    }
  }

  public invalidateModelCache(providerId?: string): void {
    if (providerId) {
      this.modelCache.delete(providerId);
    } else {
      this.modelCache.clear();
    }
  }

  private pickModelForProfile(
    profile: ModelTaskProfile,
    models: ProviderModelInfo[],
    preferredModel: string | null,
    defaultModel: string | null,
    rule: ModelRouteRuleRecord,
  ): { model: string | null; reason: string } {
    if (preferredModel) {
      if (models.length === 0) {
        return { model: preferredModel, reason: "preferred model (unverified list)" };
      }
      const exact = models.find((m) => m.id === preferredModel || m.name === preferredModel);
      if (exact) {
        if (
          rule.minContextTokens &&
          exact.capabilities.contextWindow !== null &&
          exact.capabilities.contextWindow < rule.minContextTokens
        ) {
          return {
            model: null,
            reason: `preferred model '${preferredModel}' context (${exact.capabilities.contextWindow}) < required ${rule.minContextTokens}`,
          };
        }
        return { model: exact.id, reason: `preferred model '${exact.id}' verified` };
      }
      return {
        model: null,
        reason: `preferred model '${preferredModel}' not found on provider`,
      };
    }

    if (profile === "EMBEDDINGS") {
      const embedModel = models.find((m) => /embed|bge|nomic|mxbai|minilm|e5/i.test(m.id));
      if (embedModel) {
        return { model: embedModel.id, reason: `embedding model '${embedModel.id}' detected` };
      }
      if (defaultModel && /embed|bge|nomic|mxbai|minilm|e5/i.test(defaultModel)) {
        return { model: defaultModel, reason: `default embedding model '${defaultModel}'` };
      }
      return { model: null, reason: "no embedding-capable model detected" };
    }

    const nonEmbedModels = models.filter((m) => !/embed|bge-|nomic-embed|mxbai-embed/i.test(m.id));
    const eligible = nonEmbedModels.filter((m) => {
      if (rule.requireToolCalling && !m.capabilities.toolCalling) return false;
      if (
        rule.minContextTokens &&
        m.capabilities.contextWindow !== null &&
        m.capabilities.contextWindow < rule.minContextTokens
      ) {
        return false;
      }
      return true;
    });

    if (profile === "CODE_ANALYSIS") {
      const coder = eligible.find((m) => /coder|code|deepseek|qwen.*coder|starcoder/i.test(m.id));
      if (coder) return { model: coder.id, reason: `code-specialized model '${coder.id}'` };
    }

    if (defaultModel) {
      const match = eligible.find((m) => m.id === defaultModel);
      if (match) return { model: match.id, reason: `provider default model '${match.id}'` };
      if (models.length === 0) {
        return { model: defaultModel, reason: `configured default model '${defaultModel}'` };
      }
    }

    if (eligible[0]) {
      return { model: eligible[0].id, reason: `first eligible local model '${eligible[0].id}'` };
    }
    if (defaultModel && models.length === 0) {
      return { model: defaultModel, reason: `fallback default model '${defaultModel}'` };
    }
    return { model: null, reason: "no model matched profile requirements" };
  }

  /**
   * Evaluates all registered providers and selects the best eligible local model for the profile,
   * never falling back silently to paid APIs.
   */
  public async route(
    profile: ModelTaskProfile,
    opts?: { providerId?: string; model?: string; signal?: AbortSignal },
  ): Promise<ModelRouteDecision> {
    const rule = this.getRouteRule(profile);
    const allConfigs = this.providerManager.listProviders().filter((p) => p.enabled);
    const allowPaid = this.isPaidAllowed();
    let paidProviderBlocked = false;

    const ordered: ProviderConfigRecord[] = [];
    const seen = new Set<string>();
    const pushIfFound = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      const found = allConfigs.find((c) => c.id === id);
      if (found) {
        seen.add(found.id);
        ordered.push(found);
      }
    };

    pushIfFound(opts?.providerId);
    pushIfFound(rule.preferredProviderId);
    for (const fb of rule.fallbackProviderIds) pushIfFound(fb);
    // Prioritize local free providers before any other
    for (const c of allConfigs) {
      if (c.type === "ollama" || c.type === "openai-compatible") pushIfFound(c.id);
    }
    for (const c of allConfigs) pushIfFound(c.id);

    const candidatesEvaluated: ModelRouteDecision["candidatesEvaluated"] = [];

    for (const cfg of ordered) {
      const live = this.gateway.listProviders().find((p) => p.id === cfg.id);
      if (this.isPaidProvider(cfg, live) && !allowPaid) {
        paidProviderBlocked = true;
        candidatesEvaluated.push({
          providerId: cfg.id,
          model: cfg.defaultModel,
          eligible: false,
          reason: "Blocked: paid provider disabled (allowPaidProviders=false)",
        });
        continue;
      }

      if (!live?.isConfigured()) {
        candidatesEvaluated.push({
          providerId: cfg.id,
          model: cfg.defaultModel,
          eligible: false,
          reason: "Provider adapter is not configured or not registered",
        });
        continue;
      }

      if (cfg.type === "ollama" || cfg.type === "openai-compatible") {
        const health = await this.providerManager.testProvider(cfg.id, opts?.signal, {
          silent: true,
        });
        if (!health.available) {
          candidatesEvaluated.push({
            providerId: cfg.id,
            model: cfg.defaultModel,
            eligible: false,
            reason: `Offline/unavailable: ${health.error ?? "health check failed"}`,
          });
          continue;
        }
        const models = await this.getCachedModels(cfg.id, opts?.signal);
        const picked = this.pickModelForProfile(
          profile,
          models,
          opts?.model ?? rule.preferredModel,
          cfg.defaultModel,
          rule,
        );
        if (!picked.model) {
          candidatesEvaluated.push({
            providerId: cfg.id,
            model: null,
            eligible: false,
            reason: picked.reason,
          });
          continue;
        }
        candidatesEvaluated.push({
          providerId: cfg.id,
          model: picked.model,
          eligible: true,
          reason: picked.reason,
        });
        const decision: ModelRouteDecision = {
          profile,
          providerId: cfg.id,
          model: picked.model,
          strategy: "LOCAL_LLM",
          locality: live.metadata.locality,
          reason: `Selected '${cfg.id}/${picked.model}' (${picked.reason})`,
          paidProviderBlocked,
          candidatesEvaluated,
          decidedAt: new Date().toISOString(),
        };
        this.eventBus?.emit("router:routed", decision);
        return decision;
      }

      // Custom/in-memory non-paid local adapter (e.g. local test provider)
      const chosenModel = opts?.model ?? rule.preferredModel ?? cfg.defaultModel ?? "local-default";
      candidatesEvaluated.push({
        providerId: cfg.id,
        model: chosenModel,
        eligible: true,
        reason: `Local adapter '${cfg.id}' available`,
      });
      const decision: ModelRouteDecision = {
        profile,
        providerId: cfg.id,
        model: chosenModel,
        strategy: "LOCAL_LLM",
        locality: live.metadata.locality,
        reason: `Selected '${cfg.id}/${chosenModel}'`,
        paidProviderBlocked,
        candidatesEvaluated,
        decidedAt: new Date().toISOString(),
      };
      this.eventBus?.emit("router:routed", decision);
      return decision;
    }

    const fallbackDecision: ModelRouteDecision = {
      profile,
      providerId: null,
      model: null,
      strategy: "DETERMINISTIC_FALLBACK",
      locality: "offline",
      reason: paidProviderBlocked
        ? "No eligible local provider available (paid providers blocked by allowPaidProviders=false)"
        : "No eligible local provider available; using deterministic offline fallback",
      paidProviderBlocked,
      candidatesEvaluated,
      decidedAt: new Date().toISOString(),
    };
    this.eventBus?.emit("router:routed", fallbackDecision);
    return fallbackDecision;
  }

  /**
   * Executes a routed text or streaming completion against the selected local model,
   * recording real latency, token usage, cancellation, and error telemetry.
   */
  public async invokeText(input: RouteInvocationInput): Promise<RouteInvocationResult> {
    const decision = await this.route(input.profile, {
      providerId: input.providerId,
      model: input.model,
      signal: input.signal,
    });
    if (decision.strategy !== "LOCAL_LLM" || !decision.providerId || !decision.model) {
      throw new RouterError(decision.reason, { details: { decision } });
    }

    const maxChars = input.maxContextChars ?? 24_000;
    const totalInputChars = input.systemInstruction.length + input.prompt.length;
    if (totalInputChars > maxChars) {
      throw new RouterError(
        `Prompt exceeds configured context budget (${totalInputChars} > ${maxChars} chars)`,
        { details: { totalInputChars, maxChars, profile: input.profile } },
      );
    }

    const live = this.gateway.getProvider(decision.providerId);
    const liveIsPaid = live.metadata.locality !== "local" || live.metadata.costClass !== "free";
    if (liveIsPaid && !this.isPaidAllowed()) {
      throw new RouterError(
        `Provider '${decision.providerId}' is blocked because allowPaidProviders is false`,
        { details: { providerId: decision.providerId, allowPaidProviders: false } },
      );
    }
    const streamId = crypto.randomUUID();
    const internalAbort = new AbortController();
    this.activeStreams.set(streamId, internalAbort);

    const onExternalAbort = () =>
      internalAbort.abort(input.signal?.reason ?? new Error("Cancelled by caller"));
    if (input.signal) {
      if (input.signal.aborted) {
        this.activeStreams.delete(streamId);
        throw new RouterError("Model invocation cancelled before execution", {
          details: { streamId, cancelled: true },
        });
      }
      input.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const startedMs = Date.now();
    try {
      let outputText = "";
      let inputTokens = 0;
      let outputTokens = 0;

      const emitDelta = (delta: string) => {
        input.onDelta?.(delta);
        this.eventBus?.emit("llm:stream", {
          streamId,
          providerId: decision.providerId as string,
          model: decision.model as string,
          profile: input.profile,
          delta,
          done: false,
          cancelled: false,
          timestamp: new Date().toISOString(),
        });
      };

      if (input.onDelta && live instanceof OllamaProvider) {
        const res = await live.streamChat({
          model: decision.model,
          systemInstruction: input.systemInstruction,
          prompt: input.prompt,
          formatJson: input.formatJson,
          signal: internalAbort.signal,
          onDelta: emitDelta,
        });
        outputText = res.outputText;
        inputTokens = res.inputTokens;
        outputTokens = res.outputTokens;
      } else if (input.onDelta && live instanceof OpenAICompatibleProvider) {
        const res = await live.streamChat({
          model: decision.model,
          systemInstruction: input.systemInstruction,
          prompt: input.prompt,
          signal: internalAbort.signal,
          onDelta: emitDelta,
        });
        outputText = res.outputText;
        inputTokens = res.inputTokens;
        outputTokens = res.outputTokens;
      } else {
        const res = await live.generateInteraction({
          model: decision.model,
          systemInstruction: input.systemInstruction,
          steps: [
            {
              type: "user_input",
              content: [{ type: "text", text: input.prompt }],
            },
          ],
          tools: [],
          signal: internalAbort.signal,
        });
        outputText = res.outputText;
        inputTokens = res.usage.inputTokens;
        outputTokens = res.usage.outputTokens;
        if (input.onDelta && outputText.length > 0) {
          emitDelta(outputText);
        }
      }

      const latencyMs = Date.now() - startedMs;
      this.eventBus?.emit("llm:stream", {
        streamId,
        providerId: decision.providerId,
        model: decision.model,
        profile: input.profile,
        delta: "",
        done: true,
        cancelled: false,
        timestamp: new Date().toISOString(),
      });

      this.intelligenceRepo?.recordTelemetry({
        id: crypto.randomUUID(),
        profile: input.profile,
        providerId: decision.providerId,
        model: decision.model,
        workId: input.workId ?? null,
        success: true,
        invalidOutput: false,
        cancelled: false,
        latencyMs,
        inputTokens,
        outputTokens,
        error: null,
        recordedAt: new Date().toISOString(),
      });

      if (this.onUsageRecorded) {
        const meta = live.metadata;
        const reportedTotal = inputTokens + outputTokens;
        const estimatedCostUsd = meta.locality === "local" && meta.costClass === "free" ? 0 : null;
        this.onUsageRecorded({
          providerId: decision.providerId,
          model: decision.model,
          workId: input.workId ?? null,
          durationMs: latencyMs,
          inputTokens: reportedTotal > 0 ? inputTokens : null,
          outputTokens: reportedTotal > 0 ? outputTokens : null,
          totalTokens: reportedTotal > 0 ? reportedTotal : null,
          estimatedCostUsd,
        });
      }

      return {
        decision,
        outputText,
        inputTokens,
        outputTokens,
        latencyMs,
        streamId,
      };
    } catch (error) {
      const latencyMs = Date.now() - startedMs;
      const cancelled = internalAbort.signal.aborted;
      const safeErr = redactText(error instanceof Error ? error.message : String(error));
      this.eventBus?.emit("llm:stream", {
        streamId,
        providerId: decision.providerId,
        model: decision.model,
        profile: input.profile,
        delta: "",
        done: true,
        cancelled,
        error: safeErr,
        timestamp: new Date().toISOString(),
      });
      this.intelligenceRepo?.recordTelemetry({
        id: crypto.randomUUID(),
        profile: input.profile,
        providerId: decision.providerId,
        model: decision.model,
        workId: input.workId ?? null,
        success: false,
        invalidOutput: false,
        cancelled,
        latencyMs,
        inputTokens: 0,
        outputTokens: 0,
        error: safeErr,
        recordedAt: new Date().toISOString(),
      });
      if (error instanceof RouterError) throw error;
      throw new RouterError(safeErr, {
        details: { providerId: decision.providerId, model: decision.model, cancelled },
        cause: error,
      });
    } finally {
      this.activeStreams.delete(streamId);
      input.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Executes a routed prompt and validates its structured JSON response strictly with Zod.
   */
  public async invokeStructuredJson<T>(
    input: RouteInvocationInput,
    schema: z.ZodType<T>,
  ): Promise<{ data: T; result: RouteInvocationResult }> {
    const result = await this.invokeText({ ...input, formatJson: true });
    let rawJson: unknown;
    try {
      rawJson = extractJsonFromLlmOutput(result.outputText);
    } catch (error) {
      this.intelligenceRepo?.recordTelemetry({
        id: crypto.randomUUID(),
        profile: input.profile,
        providerId: result.decision.providerId ?? "unknown",
        model: result.decision.model ?? "unknown",
        workId: input.workId ?? null,
        success: false,
        invalidOutput: true,
        cancelled: false,
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        error: "Invalid JSON syntax returned by local model",
        recordedAt: new Date().toISOString(),
      });
      throw error;
    }

    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      this.intelligenceRepo?.recordTelemetry({
        id: crypto.randomUUID(),
        profile: input.profile,
        providerId: result.decision.providerId ?? "unknown",
        model: result.decision.model ?? "unknown",
        workId: input.workId ?? null,
        success: false,
        invalidOutput: true,
        cancelled: false,
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        error: `Zod validation failed: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
        recordedAt: new Date().toISOString(),
      });
      throw new RouterError("Local model returned JSON that failed strict schema validation", {
        details: { issues: parsed.error.issues },
      });
    }

    return { data: parsed.data, result };
  }

  /**
   * Generates local dense embeddings via the routed local provider (Ollama or OpenAI-compatible).
   */
  public async generateEmbeddings(
    inputs: string[],
    opts?: { providerId?: string; model?: string; signal?: AbortSignal },
  ): Promise<{ vectors: number[][]; providerId: string; model: string }> {
    const decision = await this.route("EMBEDDINGS", opts);
    if (decision.strategy !== "LOCAL_LLM" || !decision.providerId || !decision.model) {
      throw new RouterError(decision.reason, { details: { decision } });
    }
    const live = this.gateway.getProvider(decision.providerId);
    const liveIsPaid = live.metadata.locality !== "local" || live.metadata.costClass !== "free";
    if (liveIsPaid && !this.isPaidAllowed()) {
      throw new RouterError(
        `Provider '${decision.providerId}' is blocked because allowPaidProviders is false`,
        { details: { providerId: decision.providerId, allowPaidProviders: false } },
      );
    }
    const startedMs = Date.now();
    try {
      let vectors: number[][];
      if (typeof live.generateEmbeddings === "function") {
        vectors = await live.generateEmbeddings(decision.model, inputs, opts?.signal);
      } else {
        throw new RouterError(
          `Provider '${decision.providerId}' does not support embeddings endpoint`,
        );
      }

      this.intelligenceRepo?.recordTelemetry({
        id: crypto.randomUUID(),
        profile: "EMBEDDINGS",
        providerId: decision.providerId,
        model: decision.model,
        workId: null,
        success: true,
        invalidOutput: false,
        cancelled: false,
        latencyMs: Date.now() - startedMs,
        inputTokens: inputs.reduce((acc, t) => acc + Math.ceil(t.length / 4), 0),
        outputTokens: 0,
        error: null,
        recordedAt: new Date().toISOString(),
      });

      return { vectors, providerId: decision.providerId, model: decision.model };
    } catch (error) {
      const safeErr = redactText(error instanceof Error ? error.message : String(error));
      this.intelligenceRepo?.recordTelemetry({
        id: crypto.randomUUID(),
        profile: "EMBEDDINGS",
        providerId: decision.providerId,
        model: decision.model,
        workId: null,
        success: false,
        invalidOutput: false,
        cancelled: opts?.signal?.aborted ?? false,
        latencyMs: Date.now() - startedMs,
        inputTokens: 0,
        outputTokens: 0,
        error: safeErr,
        recordedAt: new Date().toISOString(),
      });
      if (error instanceof RouterError) throw error;
      throw new RouterError(safeErr, { cause: error });
    }
  }
}
