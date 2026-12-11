import type {
  ModelCatalogEntry,
  ModelHealthRecord,
  NormalizedProviderErrorCode,
  ProviderKind,
} from "../../kernel/index.js";
import type { SqliteStage7Repository } from "../../storage/index.js";
import type { ProviderRegistry } from "../agent-gateway/index.js";

const DEFAULT_CATALOG_TIMESTAMP = "2026-12-10T00:00:00.000Z";

function unverifiedCloudPricing(source: string) {
  return {
    currency: "USD" as const,
    inputPerMillionUsd: null,
    outputPerMillionUsd: null,
    source,
    verifiedAt: null,
    verified: false,
  };
}

function localFreePricing() {
  return {
    currency: "USD" as const,
    inputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    source: "local-free-runtime",
    verifiedAt: DEFAULT_CATALOG_TIMESTAMP,
    verified: true,
  };
}

/**
 * Baseline catalog entries describing known model families and capabilities.
 * Cloud token prices are intentionally left `null` (`verified: false`) unless explicitly
 * configured with a verified pricing source — SYNAPSE never fabricates billing rates.
 */
export const DEFAULT_MODEL_CATALOG_ENTRIES: readonly ModelCatalogEntry[] = [
  {
    id: "gemini-3.8-flash",
    providerId: "gemini",
    providerKind: "gemini",
    displayName: "Gemini 3.8 Flash",
    family: "gemini",
    qualityTier: "HIGH",
    speedTier: "FAST",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: true,
      supportsVision: true,
      supportsAudio: true,
      supportsEmbeddings: false,
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "gemini-2.5-pro",
    providerId: "gemini",
    providerKind: "gemini",
    displayName: "Gemini 2.5 Pro",
    family: "gemini",
    qualityTier: "FRONTIER",
    speedTier: "THOROUGH",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: true,
      supportsVision: true,
      supportsAudio: true,
      supportsEmbeddings: false,
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 65_536,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "gpt-4o-mini",
    providerId: "openai",
    providerKind: "openai",
    displayName: "OpenAI GPT-4o Mini",
    family: "gpt-4o",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: false,
      supportsVision: true,
      supportsAudio: false,
      supportsEmbeddings: false,
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "gpt-4.1",
    providerId: "openai",
    providerKind: "openai",
    displayName: "OpenAI GPT-4.1",
    family: "gpt-4.1",
    qualityTier: "FRONTIER",
    speedTier: "BALANCED",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: true,
      supportsVision: true,
      supportsAudio: false,
      supportsEmbeddings: false,
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 32_768,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "text-embedding-3-small",
    providerId: "openai",
    providerKind: "openai",
    displayName: "OpenAI Text Embedding 3 Small",
    family: "embedding",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: false,
      supportsStreaming: false,
      supportsStructuredOutput: false,
      supportsReasoning: false,
      supportsVision: false,
      supportsAudio: false,
      supportsEmbeddings: true,
      contextWindowTokens: 8_191,
      maxOutputTokens: null,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "claude-3-5-haiku-latest",
    providerId: "anthropic",
    providerKind: "anthropic",
    displayName: "Anthropic Claude 3.5 Haiku",
    family: "claude",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: false,
      supportsVision: true,
      supportsAudio: false,
      supportsEmbeddings: false,
      contextWindowTokens: 200_000,
      maxOutputTokens: 8_192,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "claude-sonnet-4-20250514",
    providerId: "anthropic",
    providerKind: "anthropic",
    displayName: "Anthropic Claude Sonnet 4",
    family: "claude",
    qualityTier: "FRONTIER",
    speedTier: "BALANCED",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: true,
      supportsVision: true,
      supportsAudio: false,
      supportsEmbeddings: false,
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
    },
    pricing: unverifiedCloudPricing("provider-catalog-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "muse-wonder-1.0",
    providerId: "meta",
    providerKind: "meta",
    displayName: "Meta Muse Wonder 1.0",
    family: "muse",
    qualityTier: "FRONTIER",
    speedTier: "THOROUGH",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: true,
      supportsVision: true,
      supportsAudio: true,
      supportsEmbeddings: false,
      contextWindowTokens: 1_048_576,
      maxOutputTokens: null,
    },
    pricing: unverifiedCloudPricing("meta-model-api-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "muse-spark-1.3",
    providerId: "meta",
    providerKind: "meta",
    displayName: "Meta Muse Spark 1.3",
    family: "muse",
    qualityTier: "HIGH",
    speedTier: "BALANCED",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: true,
      supportsVision: true,
      supportsAudio: true,
      supportsEmbeddings: false,
      contextWindowTokens: 1_048_576,
      maxOutputTokens: null,
    },
    pricing: unverifiedCloudPricing("meta-model-api-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "muse-ember-1.1",
    providerId: "meta",
    providerKind: "meta",
    displayName: "Meta Muse Ember 1.1",
    family: "muse",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "CLOUD_STANDARD",
    isPaid: true,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: false,
      supportsVision: true,
      supportsAudio: true,
      supportsEmbeddings: false,
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 524_288,
    },
    pricing: unverifiedCloudPricing("meta-model-api-default-unpriced"),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "qwen2.5-coder:7b",
    providerId: "ollama",
    providerKind: "ollama",
    displayName: "Ollama Qwen 2.5 Coder 7B (Local)",
    family: "qwen",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "LOCAL_PRIVATE",
    isPaid: false,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: false,
      supportsVision: false,
      supportsAudio: false,
      supportsEmbeddings: false,
      contextWindowTokens: 32_768,
      maxOutputTokens: 8_192,
    },
    pricing: localFreePricing(),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "llama3.1:8b",
    providerId: "ollama",
    providerKind: "ollama",
    displayName: "Ollama Llama 3.1 8B (Local)",
    family: "llama",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "LOCAL_PRIVATE",
    isPaid: false,
    capabilities: {
      supportsToolCalling: true,
      supportsStreaming: true,
      supportsStructuredOutput: true,
      supportsReasoning: false,
      supportsVision: false,
      supportsAudio: false,
      supportsEmbeddings: false,
      contextWindowTokens: 128_000,
      maxOutputTokens: 8_192,
    },
    pricing: localFreePricing(),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
  {
    id: "nomic-embed-text",
    providerId: "ollama",
    providerKind: "ollama",
    displayName: "Ollama Nomic Embed Text (Local)",
    family: "nomic",
    qualityTier: "STANDARD",
    speedTier: "FAST",
    privacyClass: "LOCAL_PRIVATE",
    isPaid: false,
    capabilities: {
      supportsToolCalling: false,
      supportsStreaming: false,
      supportsStructuredOutput: false,
      supportsReasoning: false,
      supportsVision: false,
      supportsAudio: false,
      supportsEmbeddings: true,
      contextWindowTokens: 8_192,
      maxOutputTokens: null,
    },
    pricing: localFreePricing(),
    enabled: true,
    deprecated: false,
    source: "CATALOG_DEFAULT",
    updatedAt: DEFAULT_CATALOG_TIMESTAMP,
  },
];

export class ModelHealthTracker {
  private readonly health = new Map<string, ModelHealthRecord>();
  private readonly cooldownMs: number;

  constructor(cooldownMs = 30_000) {
    this.cooldownMs = cooldownMs;
  }

  private key(providerId: string, modelId: string): string {
    return `${providerId}::${modelId}`;
  }

  public get(providerId: string, modelId: string): ModelHealthRecord {
    const k = this.key(providerId, modelId);
    const existing = this.health.get(k);
    if (existing) {
      if (existing.cooldownUntil && Date.parse(existing.cooldownUntil) <= Date.now()) {
        const recovered: ModelHealthRecord = {
          ...existing,
          status: "HEALTHY",
          cooldownUntil: null,
          consecutiveFailures: 0,
        };
        this.health.set(k, recovered);
        return recovered;
      }
      return existing;
    }
    return {
      providerId,
      modelId,
      status: "HEALTHY",
      consecutiveFailures: 0,
      totalCalls: 0,
      failedCalls: 0,
      averageLatencyMs: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      cooldownUntil: null,
      lastErrorCode: null,
    };
  }

  public recordSuccess(providerId: string, modelId: string, latencyMs: number): ModelHealthRecord {
    const prev = this.get(providerId, modelId);
    const totalCalls = prev.totalCalls + 1;
    const prevSuccesses = Math.max(0, prev.totalCalls - prev.failedCalls);
    const averageLatencyMs =
      prev.averageLatencyMs === null
        ? Math.round(latencyMs)
        : Math.round((prev.averageLatencyMs * prevSuccesses + latencyMs) / (prevSuccesses + 1));

    const next: ModelHealthRecord = {
      providerId,
      modelId,
      status: "HEALTHY",
      consecutiveFailures: 0,
      totalCalls,
      failedCalls: prev.failedCalls,
      averageLatencyMs,
      lastSuccessAt: new Date().toISOString(),
      lastFailureAt: prev.lastFailureAt,
      cooldownUntil: null,
      lastErrorCode: null,
    };
    this.health.set(this.key(providerId, modelId), next);
    return next;
  }

  public recordFailure(
    providerId: string,
    modelId: string,
    errorCode: NormalizedProviderErrorCode,
    retryAfterMs?: number,
  ): ModelHealthRecord {
    const prev = this.get(providerId, modelId);
    if (
      errorCode === "CANCELLED" ||
      errorCode === "POLICY_DENIED" ||
      errorCode === "INVALID_REQUEST" ||
      errorCode === "CONTEXT_LENGTH"
    ) {
      return prev;
    }

    const consecutiveFailures = prev.consecutiveFailures + 1;
    const now = Date.now();
    let status: ModelHealthRecord["status"] = "DEGRADED";
    let cooldownUntil: string | null = prev.cooldownUntil;

    if (errorCode === "RATE_LIMITED") {
      status = "COOLDOWN";
      cooldownUntil = new Date(now + Math.max(1_000, retryAfterMs ?? 15_000)).toISOString();
    } else if (errorCode === "AUTH_FAILED") {
      status = "UNAVAILABLE";
      cooldownUntil = new Date(now + this.cooldownMs).toISOString();
    } else if (consecutiveFailures >= 3) {
      status = "COOLDOWN";
      cooldownUntil = new Date(now + this.cooldownMs).toISOString();
    }

    const next: ModelHealthRecord = {
      providerId,
      modelId,
      status,
      consecutiveFailures,
      totalCalls: prev.totalCalls + 1,
      failedCalls: prev.failedCalls + 1,
      averageLatencyMs: prev.averageLatencyMs,
      lastSuccessAt: prev.lastSuccessAt,
      lastFailureAt: new Date(now).toISOString(),
      cooldownUntil,
      lastErrorCode: errorCode,
    };
    this.health.set(this.key(providerId, modelId), next);
    return next;
  }

  public reset(providerId?: string, modelId?: string): void {
    if (providerId && modelId) {
      this.health.delete(this.key(providerId, modelId));
      return;
    }
    if (providerId) {
      const prefix = `${providerId}::`;
      for (const k of this.health.keys()) {
        if (k.startsWith(prefix)) {
          this.health.delete(k);
        }
      }
      return;
    }
    this.health.clear();
  }

  public listAll(): ModelHealthRecord[] {
    return [...this.health.values()].map((entry) => this.get(entry.providerId, entry.modelId));
  }
}

export interface ModelCatalogOptions {
  repository?: SqliteStage7Repository;
  seedDefaults?: boolean;
}

/**
 * Extensible ModelCatalog & ModelRegistry storing model capabilities, verified/unknown
 * pricing, privacy classification, and live provider discovery results.
 */
export class ModelCatalog {
  private readonly entries = new Map<string, ModelCatalogEntry>();
  private readonly repository?: SqliteStage7Repository;
  public readonly health: ModelHealthTracker;

  constructor(options: ModelCatalogOptions = {}) {
    this.repository = options.repository;
    this.health = new ModelHealthTracker();

    if (options.seedDefaults !== false) {
      for (const entry of DEFAULT_MODEL_CATALOG_ENTRIES) {
        this.entries.set(this.key(entry.providerId, entry.id), entry);
      }
    }

    if (this.repository) {
      const persisted = this.repository.listModels();
      for (const entry of persisted) {
        this.entries.set(this.key(entry.providerId, entry.id), entry);
      }
    }
  }

  private key(providerId: string, modelId: string): string {
    return `${providerId}::${modelId}`;
  }

  public registerModel(entry: ModelCatalogEntry): ModelCatalogEntry {
    const normalized: ModelCatalogEntry = {
      ...entry,
      updatedAt: entry.updatedAt || new Date().toISOString(),
    };
    this.entries.set(this.key(normalized.providerId, normalized.id), normalized);
    this.repository?.upsertModel(normalized);
    return normalized;
  }

  public getModel(providerId: string, modelId: string): ModelCatalogEntry | null {
    return this.entries.get(this.key(providerId, modelId)) ?? null;
  }

  public findByModelId(modelId: string): ModelCatalogEntry[] {
    return this.listModels().filter((m) => m.id === modelId);
  }

  public listModels(filter?: {
    providerId?: string;
    providerKind?: ProviderKind;
    enabledOnly?: boolean;
    localOnly?: boolean;
  }): ModelCatalogEntry[] {
    let items = [...this.entries.values()];
    if (filter?.providerId) {
      items = items.filter((m) => m.providerId === filter.providerId);
    }
    if (filter?.providerKind) {
      items = items.filter((m) => m.providerKind === filter.providerKind);
    }
    if (filter?.enabledOnly) {
      items = items.filter((m) => m.enabled && !m.deprecated);
    }
    if (filter?.localOnly) {
      items = items.filter((m) => m.privacyClass === "LOCAL_PRIVATE" && !m.isPaid);
    }
    return items.sort((a, b) =>
      `${a.providerId}::${a.id}`.localeCompare(`${b.providerId}::${b.id}`),
    );
  }

  /**
   * Discovers models from live providers via ProviderRegistry without overwriting
   * explicit USER_OVERRIDE catalog entries, curated CATALOG_DEFAULT metadata, or verified pricing.
   */
  public async syncFromProviderRegistry(
    providerRegistry: ProviderRegistry,
    signal?: AbortSignal,
  ): Promise<number> {
    let discoveredCount = 0;
    for (const provider of providerRegistry.list()) {
      const discovered = await providerRegistry.discoverModels(provider.id, signal);
      for (const model of discovered) {
        const existing = this.getModel(model.providerId, model.id);
        if (existing?.source === "USER_OVERRIDE") {
          continue;
        }
        const merged: ModelCatalogEntry = existing
          ? {
              ...model,
              qualityTier:
                existing.source === "CATALOG_DEFAULT" ? existing.qualityTier : model.qualityTier,
              speedTier:
                existing.source === "CATALOG_DEFAULT" ? existing.speedTier : model.speedTier,
              enabled: existing.enabled,
              deprecated: existing.deprecated,
              pricing: existing.pricing.verified ? existing.pricing : model.pricing,
              capabilities: {
                ...model.capabilities,
                supportsReasoning:
                  existing.source === "CATALOG_DEFAULT"
                    ? existing.capabilities.supportsReasoning
                    : model.capabilities.supportsReasoning,
                supportsVision:
                  existing.source === "CATALOG_DEFAULT"
                    ? existing.capabilities.supportsVision
                    : model.capabilities.supportsVision,
                supportsAudio:
                  existing.source === "CATALOG_DEFAULT"
                    ? existing.capabilities.supportsAudio
                    : model.capabilities.supportsAudio,
                contextWindowTokens:
                  model.capabilities.contextWindowTokens ??
                  existing.capabilities.contextWindowTokens,
                maxOutputTokens:
                  model.capabilities.maxOutputTokens ?? existing.capabilities.maxOutputTokens,
              },
            }
          : model;
        this.registerModel(merged);
        discoveredCount += 1;
      }
    }
    return discoveredCount;
  }
}

export { ModelCatalog as ModelRegistry };
