import crypto from "node:crypto";
import type {
  BenchmarkCategory,
  CostClassification,
  ModelCatalogEntry,
  ModelHealthRecord,
  ModelQualityTier,
  ModelRoutingDecision,
  ModelRoutingRecommendation,
  ModelSelectionCriteria,
  ModelSpeedTier,
  NormalizedProviderErrorCode,
  RoutingCandidateEvaluation,
  SynapseEventBus,
} from "../../kernel/index.js";
import type { ProviderRegistry } from "../agent-gateway/index.js";
import type { ModelCatalog } from "./model-catalog.js";
import type { ModelIntelligenceService } from "./model-intelligence.js";

const QUALITY_RANK: Record<ModelQualityTier, number> = {
  BASIC: 1,
  STANDARD: 2,
  HIGH: 3,
  FRONTIER: 4,
};

const SPEED_RANK: Record<ModelSpeedTier, number> = {
  THOROUGH: 1,
  BALANCED: 2,
  FAST: 3,
};

export function estimateCostForModel(
  model: ModelCatalogEntry,
  inputTokens: number,
  outputTokens: number,
  isTrulyLocalOverride?: boolean,
  thoughtTokens = 0,
): { estimatedCostUsd: number | null; costStatus: CostClassification } {
  const isTrulyLocal =
    isTrulyLocalOverride !== undefined
      ? isTrulyLocalOverride
      : !model.isPaid && model.privacyClass === "LOCAL_PRIVATE";
  if (isTrulyLocal) {
    return { estimatedCostUsd: 0, costStatus: "FREE_LOCAL" };
  }
  if (
    model.pricing.verified &&
    model.pricing.inputPerMillionUsd !== null &&
    model.pricing.outputPerMillionUsd !== null
  ) {
    const billableOutputTokens = Math.max(0, outputTokens) + Math.max(0, thoughtTokens);
    const cost =
      (Math.max(0, inputTokens) / 1_000_000) * model.pricing.inputPerMillionUsd +
      (billableOutputTokens / 1_000_000) * model.pricing.outputPerMillionUsd;
    return {
      estimatedCostUsd: Math.round(cost * 1_000_000) / 1_000_000,
      costStatus: "KNOWN",
    };
  }
  return { estimatedCostUsd: null, costStatus: "UNKNOWN" };
}

function mapCriteriaToBenchmarkCategory(criteria: ModelSelectionCriteria): BenchmarkCategory {
  if (criteria.requireToolCalling) return "AGENTIC";
  if (criteria.requireStructuredOutput || criteria.profile === "STRUCTURED_EXTRACTION") {
    return "STRUCTURED_OUTPUT";
  }
  if (criteria.profile === "CODE_ANALYSIS") return "CODING";
  if (
    criteria.profile === "DEEP_RESEARCH" ||
    criteria.profile === "SUMMARIZATION" ||
    criteria.profile === "EXERCISE_GENERATION"
  ) {
    return "KNOWLEDGE";
  }
  return "REASONING";
}

export interface ModelRouterOptions {
  catalog: ModelCatalog;
  providerRegistry: ProviderRegistry;
  isPaidAllowed: () => boolean;
  allowedProviders?: () => string[];
  eventBus?: SynapseEventBus;
  modelIntelligence?: ModelIntelligenceService;
  /** Enable confidence-gated adaptive quality priors in AUTO / QUALITY_OPTIMIZED / LOCAL_FIRST. Default: true when modelIntelligence is supplied. */
  enableAdaptiveHistoryPriors?: boolean;
}

interface ScoredCandidate {
  model: ModelCatalogEntry;
  score: number;
  estimatedCostUsd: number | null;
  costStatus: CostClassification;
  providerIsPaid: boolean;
  reason: string;
}

/**
 * Deterministic multi-criteria ModelSelector evaluating provider availability,
 * paid-provider policy, privacy constraints, capabilities, health, latency, cost,
 * and quality across all 9 Stage 7 routing modes.
 */
export class ModelSelector {
  constructor(
    private readonly catalog: ModelCatalog,
    private readonly providerRegistry: ProviderRegistry,
    private readonly isPaidAllowed: () => boolean,
    private readonly allowedProviders?: () => string[],
    private readonly modelIntelligence?: ModelIntelligenceService,
    private readonly enableAdaptiveHistoryPriors = true,
  ) {}

  public evaluateCandidates(criteria: ModelSelectionCriteria): {
    eligible: ScoredCandidate[];
    evaluations: RoutingCandidateEvaluation[];
    blockedByPolicy: boolean;
  } {
    const allowPaid = this.isPaidAllowed();
    const allowList = this.allowedProviders?.() ?? [];
    const inputTokens = Math.max(0, criteria.estimatedInputTokens ?? 1_000);
    const outputTokens = Math.max(0, criteria.expectedOutputTokens ?? 500);

    const registeredIds = new Set(this.providerRegistry.list().map((p) => p.id));
    const models = this.catalog.listModels({ enabledOnly: true });

    const eligible: ScoredCandidate[] = [];
    const evaluations: RoutingCandidateEvaluation[] = [];
    let blockedByPolicy = false;

    for (const model of models) {
      if (!registeredIds.has(model.providerId)) {
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: "provider_not_registered",
        });
        continue;
      }

      // MANUAL mode strictly allows only the explicitly pinned provider + model
      if (criteria.mode === "MANUAL") {
        if (model.providerId !== criteria.manualProviderId || model.id !== criteria.manualModelId) {
          continue;
        }
      }

      if (allowList.length > 0 && !allowList.includes(model.providerId)) {
        blockedByPolicy = true;
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: "provider_not_in_allowlist",
        });
        continue;
      }

      const liveProvider = this.providerRegistry.get(model.providerId);
      if (!liveProvider?.isConfigured()) {
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: "provider_not_configured",
        });
        continue;
      }

      const providerIsPaid = model.isPaid || this.providerRegistry.isPaidProvider(model.providerId);
      if (providerIsPaid && !allowPaid) {
        blockedByPolicy = true;
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: "paid_provider_blocked_by_policy",
        });
        continue;
      }

      const isTrulyLocal =
        model.privacyClass === "LOCAL_PRIVATE" &&
        liveProvider.metadata.locality === "local" &&
        !providerIsPaid;

      if ((criteria.mode === "PRIVACY_FIRST" || criteria.privacyRequired) && !isTrulyLocal) {
        blockedByPolicy = true;
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: "privacy_requires_local_model",
        });
        continue;
      }

      // Health & rate-limit cooldown checks
      const providerHealth = this.providerRegistry.getHealth(model.providerId);
      if (
        providerHealth.state === "RATE_LIMITED" ||
        providerHealth.state === "UNAVAILABLE" ||
        providerHealth.state === "UNCONFIGURED"
      ) {
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: `provider_health_${providerHealth.state.toLowerCase()}`,
        });
        continue;
      }

      const modelHealth = this.catalog.health.get(model.providerId, model.id);
      if (modelHealth.status === "COOLDOWN" || modelHealth.status === "UNAVAILABLE") {
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: `model_health_${modelHealth.status.toLowerCase()}`,
        });
        continue;
      }

      // Capability filters
      const capError = this.checkCapabilities(model, criteria, modelHealth);
      if (capError) {
        evaluations.push({
          providerId: model.providerId,
          modelId: model.id,
          eligible: false,
          score: -1,
          reason: capError,
        });
        continue;
      }

      const { estimatedCostUsd, costStatus } = estimateCostForModel(
        model,
        inputTokens,
        outputTokens,
        isTrulyLocal,
      );
      if (criteria.maxEstimatedCostUsd !== undefined) {
        if (estimatedCostUsd !== null && estimatedCostUsd > criteria.maxEstimatedCostUsd) {
          evaluations.push({
            providerId: model.providerId,
            modelId: model.id,
            eligible: false,
            score: -1,
            reason: `estimated_cost_exceeds_budget(${estimatedCostUsd}>${criteria.maxEstimatedCostUsd})`,
          });
          continue;
        }
        // Fail-closed: an explicit USD budget must not be bypassed by a paid/cloud model with UNKNOWN pricing
        if (providerIsPaid && (estimatedCostUsd === null || costStatus === "UNKNOWN")) {
          evaluations.push({
            providerId: model.providerId,
            modelId: model.id,
            eligible: false,
            score: -1,
            reason: "unknown_cost_blocked_by_usd_budget",
          });
          continue;
        }
      }

      const baseScored = this.scoreModel(
        model,
        criteria,
        modelHealth,
        estimatedCostUsd,
        costStatus,
        isTrulyLocal,
      );
      let finalScore = baseScored.score;
      let finalReason = baseScored.reason;
      // Apply confidence-gated historical quality priors strictly AFTER all security/privacy/budget/health gates
      if (
        this.modelIntelligence &&
        this.enableAdaptiveHistoryPriors &&
        criteria.mode !== "MANUAL" &&
        criteria.mode !== "PREFERRED_MODEL"
      ) {
        const category = mapCriteriaToBenchmarkCategory(criteria);
        const signal = this.modelIntelligence.getAdaptiveRoutingSignal(
          model.providerId,
          model.id,
          category,
        );
        if (signal) {
          finalScore = Math.round((finalScore + signal.routingBonus) * 100) / 100;
          finalReason = `${finalReason}+history(${category}:${signal.confidence},n=${signal.sampleCount},bonus=${signal.routingBonus})`;
        }
      }
      eligible.push({
        model,
        score: finalScore,
        estimatedCostUsd,
        costStatus,
        providerIsPaid,
        reason: finalReason,
      });
      evaluations.push({
        providerId: model.providerId,
        modelId: model.id,
        eligible: true,
        score: finalScore,
        reason: finalReason,
      });
    }

    // Deterministic sort: highest score first, then stable lexical tie-break on providerId::modelId
    eligible.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return `${a.model.providerId}::${a.model.id}`.localeCompare(
        `${b.model.providerId}::${b.model.id}`,
      );
    });

    return { eligible, evaluations, blockedByPolicy };
  }

  private checkCapabilities(
    model: ModelCatalogEntry,
    criteria: ModelSelectionCriteria,
    health: ModelHealthRecord,
  ): string | null {
    const caps = model.capabilities;
    if (criteria.profile === "EMBEDDINGS" || criteria.requireEmbeddings) {
      if (!caps.supportsEmbeddings) return "missing_embeddings_capability";
    } else if (caps.supportsEmbeddings && !caps.supportsStreaming && !caps.supportsToolCalling) {
      return "embedding_only_model";
    }
    if (criteria.requireToolCalling && !caps.supportsToolCalling) {
      return "missing_tool_calling";
    }
    if (criteria.requireStreaming && !caps.supportsStreaming) {
      return "missing_streaming";
    }
    if (criteria.requireStructuredOutput && !caps.supportsStructuredOutput) {
      return "missing_structured_output";
    }
    if (criteria.requireVision && !caps.supportsVision) {
      return "missing_vision";
    }
    const requiredContext = Math.max(
      criteria.minContextTokens ?? 0,
      criteria.estimatedInputTokens ?? 0,
    );
    if (
      requiredContext > 0 &&
      caps.contextWindowTokens !== null &&
      caps.contextWindowTokens < requiredContext
    ) {
      return `context_window_too_small(${caps.contextWindowTokens}<${requiredContext})`;
    }
    if (
      criteria.maxLatencyMs !== undefined &&
      health.averageLatencyMs !== null &&
      health.averageLatencyMs > criteria.maxLatencyMs
    ) {
      return `latency_exceeds_limit(${health.averageLatencyMs}>${criteria.maxLatencyMs})`;
    }
    return null;
  }

  private scoreModel(
    model: ModelCatalogEntry,
    criteria: ModelSelectionCriteria,
    health: ModelHealthRecord,
    estimatedCostUsd: number | null,
    costStatus: CostClassification,
    isLocal: boolean,
  ): { score: number; reason: string } {
    const q = QUALITY_RANK[model.qualityTier];
    const s = SPEED_RANK[model.speedTier];
    const healthPenalty = health.status === "DEGRADED" ? -25 : 0;
    const latencyBonus =
      health.averageLatencyMs !== null
        ? Math.max(0, 20 - Math.min(20, Math.floor(health.averageLatencyMs / 250)))
        : 5;
    const contextBonus =
      model.capabilities.contextWindowTokens !== null
        ? Math.min(15, Math.floor(model.capabilities.contextWindowTokens / 100_000) * 3)
        : 0;
    const reasoningBonus = model.capabilities.supportsReasoning ? 10 : 0;

    switch (criteria.mode) {
      case "MANUAL":
        return { score: 1000, reason: "manual_exact_pin" };

      case "PREFERRED_MODEL": {
        const exact = model.id === criteria.preferredModelId ? 500 : 0;
        const providerMatch =
          criteria.preferredProviderId && model.providerId === criteria.preferredProviderId
            ? 80
            : 0;
        return {
          score: exact + providerMatch + q * 20 + s * 10 + healthPenalty,
          reason: exact > 0 ? "preferred_model_matched" : "preferred_model_fallback_candidate",
        };
      }

      case "PREFERRED_PROVIDER": {
        const match = model.providerId === criteria.preferredProviderId ? 400 : 0;
        return {
          score: match + q * 25 + s * 10 + contextBonus + healthPenalty,
          reason:
            match > 0 ? "preferred_provider_matched" : "preferred_provider_fallback_candidate",
        };
      }

      case "LOCAL_FIRST":
        return {
          score: (isLocal ? 400 : 0) + q * 20 + s * 15 + latencyBonus + healthPenalty,
          reason: isLocal ? "local_first_preferred" : "local_first_cloud_fallback",
        };

      case "PRIVACY_FIRST":
        return {
          score: 500 + q * 25 + s * 15 + latencyBonus + healthPenalty,
          reason: "privacy_first_local_verified",
        };

      case "COST_OPTIMIZED": {
        let costScore = 0;
        if (costStatus === "FREE_LOCAL") {
          costScore = 400;
        } else if (costStatus === "KNOWN" && estimatedCostUsd !== null) {
          // Strictly monotonic hyperbolic decay across all positive USD costs
          costScore = Math.round((300 / (1 + estimatedCostUsd * 100)) * 100) / 100;
        } else {
          // Unknown cloud pricing strictly ranks below all verified-cost candidates
          costScore = -100;
        }
        return {
          score: costScore + q * 15 + s * 10 + healthPenalty,
          reason: `cost_optimized(${costStatus})`,
        };
      }

      case "QUALITY_OPTIMIZED":
        return {
          score: q * 100 + reasoningBonus * 3 + contextBonus * 2 + healthPenalty,
          reason: `quality_optimized(${model.qualityTier})`,
        };

      case "LOW_LATENCY":
        return {
          score: s * 100 + latencyBonus * 5 + (isLocal ? 30 : 0) + healthPenalty,
          reason: `low_latency(${model.speedTier},avg=${health.averageLatencyMs ?? "n/a"}ms)`,
        };

      default: {
        // AUTO mode: explicit complexity takes precedence over profile default
        const effectiveComplexity =
          criteria.complexity ??
          (criteria.profile === "COMPLEX_PLANNING" ||
          criteria.profile === "DEEP_RESEARCH" ||
          criteria.profile === "CODE_ANALYSIS"
            ? "HIGH"
            : criteria.profile === "CLASSIFICATION" || criteria.profile === "SUMMARIZATION"
              ? "LOW"
              : "MEDIUM");
        const score =
          effectiveComplexity === "HIGH"
            ? q * 60 + reasoningBonus * 2 + contextBonus + (isLocal ? 25 : 0) + healthPenalty
            : effectiveComplexity === "LOW"
              ? (isLocal ? 80 : 0) + s * 50 + q * 20 + latencyBonus + healthPenalty
              : (isLocal ? 60 : 0) + q * 35 + s * 25 + latencyBonus + contextBonus + healthPenalty;
        return {
          score,
          reason: `auto(${criteria.profile},complexity=${effectiveComplexity})`,
        };
      }
    }
  }
}

/**
 * Coordinates cross-model / cross-provider fallback eligibility while enforcing
 * fail-closed boundaries (never falls back on MANUAL, AUTH_FAILED, CANCELLED,
 * POLICY_DENIED, or INVALID_REQUEST).
 */
export class ModelFallbackEngine {
  private static readonly FALLBACK_ELIGIBLE_ERRORS = new Set<NormalizedProviderErrorCode>([
    "RATE_LIMITED",
    "PROVIDER_UNAVAILABLE",
    "NETWORK",
    "TIMEOUT",
  ]);

  public canFallback(
    decision: ModelRoutingDecision,
    errorCode: NormalizedProviderErrorCode,
    attemptedKeys: ReadonlySet<string>,
    failedProviderIds?: string | ReadonlySet<string>,
  ): { providerId: string; modelId: string } | null {
    if (decision.mode === "MANUAL") {
      return null;
    }
    if (!ModelFallbackEngine.FALLBACK_ELIGIBLE_ERRORS.has(errorCode)) {
      return null;
    }
    const skipProviders =
      failedProviderIds === undefined
        ? null
        : typeof failedProviderIds === "string"
          ? errorCode === "RATE_LIMITED" ||
            errorCode === "PROVIDER_UNAVAILABLE" ||
            errorCode === "NETWORK"
            ? new Set([failedProviderIds])
            : null
          : failedProviderIds;

    for (const candidate of decision.fallbackChain) {
      const k = `${candidate.providerId}::${candidate.modelId}`;
      if (attemptedKeys.has(k)) continue;
      if (skipProviders?.has(candidate.providerId)) continue;
      return candidate;
    }
    return null;
  }
}

/**
 * Stage 7 ModelRouter providing deterministic model selection across all 9 routing modes,
 * explicit audit reasons, fallback chains, and event emission.
 */
export class ModelRouter {
  public readonly selector: ModelSelector;
  public readonly fallbackEngine: ModelFallbackEngine;
  private readonly eventBus?: SynapseEventBus;
  private readonly providerRegistry: ProviderRegistry;
  private readonly modelIntelligence?: ModelIntelligenceService;
  private readonly isPaidAllowedFn: () => boolean;
  private readonly allowedProvidersFn?: () => string[];

  constructor(options: ModelRouterOptions) {
    this.providerRegistry = options.providerRegistry;
    this.eventBus = options.eventBus;
    this.modelIntelligence = options.modelIntelligence;
    this.isPaidAllowedFn = options.isPaidAllowed;
    this.allowedProvidersFn = options.allowedProviders;
    this.selector = new ModelSelector(
      options.catalog,
      options.providerRegistry,
      options.isPaidAllowed,
      options.allowedProviders,
      options.modelIntelligence,
      options.enableAdaptiveHistoryPriors ?? true,
    );
    this.fallbackEngine = new ModelFallbackEngine();
  }

  public recommendForCategory(
    category: BenchmarkCategory,
    opts?: {
      benchmarkVersion?: string;
      localOnly?: boolean;
      preferLowLatency?: boolean;
      preferLowCost?: boolean;
    },
  ): ModelRoutingRecommendation {
    if (!this.modelIntelligence) {
      return {
        category,
        benchmarkVersion: opts?.benchmarkVersion ?? null,
        recommendedProviderId: null,
        recommendedModelId: null,
        confidence: "LOW",
        sampleCount: 0,
        averageScore: null,
        averageLatencyMs: null,
        costStatus: "UNKNOWN",
        reason: "ModelIntelligenceService is not attached to ModelRouter",
        eligibleForAdaptiveRouting: false,
        alternatives: [],
      };
    }
    const allowPaid = this.isPaidAllowedFn();
    const allowList = this.allowedProvidersFn?.() ?? [];
    const eligibleProviders = this.providerRegistry
      .list()
      .filter((p) => {
        if (!p.isConfigured()) return false;
        if (allowList.length > 0 && !allowList.includes(p.id)) return false;
        const paid = this.providerRegistry.isPaidProvider(p.id);
        if (paid && !allowPaid) return false;
        if (opts?.localOnly && (paid || p.metadata.locality !== "local")) return false;
        const health = this.providerRegistry.getHealth(p.id);
        return (
          health.state !== "UNAVAILABLE" &&
          health.state !== "RATE_LIMITED" &&
          health.state !== "UNCONFIGURED"
        );
      })
      .map((p) => p.id);

    return this.modelIntelligence.recommendForCategory(category, {
      ...opts,
      allowedProviderIds: eligibleProviders,
    });
  }

  public route(
    criteria: ModelSelectionCriteria,
    opts?: { emitEvent?: boolean },
  ): ModelRoutingDecision {
    const decidedAt = new Date().toISOString();
    const { eligible, evaluations, blockedByPolicy } = this.selector.evaluateCandidates(criteria);

    if (eligible.length === 0) {
      const decision: ModelRoutingDecision = {
        decisionId: crypto.randomUUID(),
        projectId: criteria.projectId ?? null,
        workOrderId: criteria.workOrderId ?? null,
        selected: false,
        providerId: null,
        modelId: null,
        providerKind: null,
        mode: criteria.mode,
        profile: criteria.profile,
        locality: "offline",
        isPaid: false,
        estimatedInputTokens: criteria.estimatedInputTokens ?? 0,
        estimatedCostUsd: null,
        costStatus: "UNKNOWN",
        fallbackChain: [],
        consideredCandidates: evaluations,
        reason: blockedByPolicy
          ? `No eligible model available for mode=${criteria.mode} (blocked by paid/privacy/allowlist policy)`
          : `No healthy configured model satisfies criteria for mode=${criteria.mode}, profile=${criteria.profile}`,
        blockedByPolicy,
        deterministicFallback: true,
        decidedAt,
      };
      if (opts?.emitEvent !== false) {
        this.eventBus?.emit("ai:routed", decision);
      }
      return decision;
    }

    const winner = eligible[0] as ScoredCandidate;
    const live = this.providerRegistry.get(winner.model.providerId);
    const locality =
      live?.metadata.locality ??
      (winner.model.privacyClass === "LOCAL_PRIVATE" ? "local" : "cloud");
    const fallbackChain =
      criteria.mode === "MANUAL"
        ? []
        : eligible.slice(1, 5).map((item) => ({
            providerId: item.model.providerId,
            modelId: item.model.id,
          }));

    const decision: ModelRoutingDecision = {
      decisionId: crypto.randomUUID(),
      projectId: criteria.projectId ?? null,
      workOrderId: criteria.workOrderId ?? null,
      selected: true,
      providerId: winner.model.providerId,
      modelId: winner.model.id,
      providerKind: winner.model.providerKind,
      mode: criteria.mode,
      profile: criteria.profile,
      locality,
      isPaid: winner.providerIsPaid,
      estimatedInputTokens: criteria.estimatedInputTokens ?? 0,
      estimatedCostUsd: winner.estimatedCostUsd,
      costStatus: winner.costStatus,
      fallbackChain,
      consideredCandidates: evaluations,
      reason: `Selected ${winner.model.providerId}/${winner.model.id} via ${criteria.mode}: ${winner.reason} (score=${winner.score})`,
      blockedByPolicy: false,
      deterministicFallback: false,
      decidedAt,
    };

    if (opts?.emitEvent !== false) {
      this.eventBus?.emit("ai:routed", decision);
    }
    return decision;
  }
}
