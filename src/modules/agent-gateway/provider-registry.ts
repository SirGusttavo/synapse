import type { ProviderHealthReport } from "../../kernel/stage3-types.js";
import type {
  ModelCatalogEntry,
  ProviderHealthSnapshot,
  ProviderHealthState,
  ProviderKind,
} from "../../kernel/stage7-types.js";
import type { AgentGateway } from "./gateway.js";
import type { ProviderManager } from "./provider-manager.js";
import { normalizeProviderError } from "./providers/error-normalizer.js";
import { isLoopbackUrl } from "./providers/local-http.js";
import type { IAgentProvider } from "./types.js";

export interface ProviderRegistryOptions {
  gateway: AgentGateway;
  providerManager?: ProviderManager;
  /** Cooldown duration (ms) applied after 3 consecutive non-rate-limit failures. Default: 30s. */
  failureCooldownMs?: number;
}

function isHealthSnapshot(
  value: ProviderHealthSnapshot | ProviderHealthReport,
): value is ProviderHealthSnapshot {
  return "state" in value && "providerKind" in value;
}

export function inferProviderKind(
  provider: IAgentProvider,
  configType?: ProviderKind,
): ProviderKind {
  if (configType) return configType;
  if (provider.id === "gemini") return "gemini";
  if (provider.id === "openai") return "openai";
  if (provider.id === "anthropic") return "anthropic";
  if (provider.id === "meta") return "meta";
  if (provider.id === "ollama" || provider.id.startsWith("ollama")) return "ollama";
  return "openai-compatible";
}

/**
 * Unified Stage 7 ProviderRegistry managing adapter lookup, live health probing,
 * rate-limit cooldown tracking, and connection health state across Gemini, OpenAI,
 * Anthropic, Ollama, and OpenAI-compatible providers.
 */
export class ProviderRegistry {
  private readonly gateway: AgentGateway;
  private readonly providerManager?: ProviderManager;
  private readonly failureCooldownMs: number;
  private readonly healthByProvider = new Map<string, ProviderHealthSnapshot>();

  constructor(options: ProviderRegistryOptions) {
    this.gateway = options.gateway;
    this.providerManager = options.providerManager;
    this.failureCooldownMs = options.failureCooldownMs ?? 30_000;

    this.gateway.setOutcomeObserver((outcome) => {
      this.recordOutcome(outcome);
    });
  }

  public register(provider: IAgentProvider): void {
    this.gateway.registerProvider(provider);
    const kind = inferProviderKind(provider);
    this.healthByProvider.set(provider.id, {
      providerId: provider.id,
      providerKind: kind,
      state: provider.isConfigured() ? "HEALTHY" : "UNCONFIGURED",
      available: provider.isConfigured(),
      latencyMs: null,
      modelsCount: null,
      consecutiveFailures: 0,
      rateLimitedUntil: null,
      lastError: provider.isConfigured() ? null : "Provider credentials not configured",
      checkedAt: new Date().toISOString(),
    });
  }

  public unregister(providerId: string): boolean {
    this.healthByProvider.delete(providerId);
    return this.gateway.unregisterProvider(providerId);
  }

  public invalidateHealth(providerId?: string): void {
    if (providerId) {
      this.healthByProvider.delete(providerId);
    } else {
      this.healthByProvider.clear();
    }
  }

  public get(providerId: string): IAgentProvider | null {
    return this.gateway.hasProvider(providerId) ? this.gateway.getProvider(providerId) : null;
  }

  public list(): IAgentProvider[] {
    return this.gateway.listProviders();
  }

  public getProviderKind(providerId: string): ProviderKind {
    const cfg = this.providerManager?.getProviderConfig(providerId);
    const live = this.get(providerId);
    if (live) {
      return inferProviderKind(live, cfg?.type);
    }
    return cfg?.type ?? "openai-compatible";
  }

  public isPaidProvider(providerId: string): boolean {
    const live = this.get(providerId);
    if (live) {
      return live.metadata.locality === "cloud" || live.metadata.costClass !== "free";
    }
    const cfg = this.providerManager?.getProviderConfig(providerId);
    if (!cfg) return true;
    if (
      cfg.type === "gemini" ||
      cfg.type === "openai" ||
      cfg.type === "anthropic" ||
      cfg.type === "meta"
    ) {
      return true;
    }
    if (cfg.baseUrl && !isLoopbackUrl(cfg.baseUrl)) {
      return true;
    }
    return false;
  }

  public recordOutcome(outcome: {
    providerId: string;
    model: string;
    ok: boolean;
    latencyMs: number;
    retryAfterMs?: number;
    errorCode?: string;
  }): ProviderHealthSnapshot {
    if (
      !outcome.ok &&
      (outcome.errorCode === "CANCELLED" ||
        outcome.errorCode === "POLICY_DENIED" ||
        outcome.errorCode === "INVALID_REQUEST" ||
        outcome.errorCode === "CONTEXT_LENGTH")
    ) {
      return this.getHealth(outcome.providerId);
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const kind = this.getProviderKind(outcome.providerId);
    const prev = this.healthByProvider.get(outcome.providerId);

    if (outcome.ok) {
      const next: ProviderHealthSnapshot = {
        providerId: outcome.providerId,
        providerKind: kind,
        state: "HEALTHY",
        available: true,
        latencyMs: outcome.latencyMs,
        modelsCount: prev?.modelsCount ?? null,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: null,
        checkedAt: nowIso,
      };
      this.healthByProvider.set(outcome.providerId, next);
      return next;
    }

    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    let state: ProviderHealthState = consecutiveFailures >= 3 ? "UNAVAILABLE" : "DEGRADED";
    let rateLimitedUntil: string | null = prev?.rateLimitedUntil ?? null;

    if (outcome.errorCode === "RATE_LIMITED") {
      state = "RATE_LIMITED";
      const cooldown = Math.max(1_000, outcome.retryAfterMs ?? 15_000);
      rateLimitedUntil = new Date(now + cooldown).toISOString();
    } else if (outcome.errorCode === "AUTH_FAILED") {
      state = "UNCONFIGURED";
      rateLimitedUntil = new Date(now + this.failureCooldownMs).toISOString();
    } else if (consecutiveFailures >= 3) {
      rateLimitedUntil = new Date(now + this.failureCooldownMs).toISOString();
    }

    const next: ProviderHealthSnapshot = {
      providerId: outcome.providerId,
      providerKind: kind,
      state,
      available: state === "DEGRADED",
      latencyMs: outcome.latencyMs,
      modelsCount: prev?.modelsCount ?? null,
      consecutiveFailures,
      rateLimitedUntil,
      lastError: outcome.errorCode ?? "Provider call failed",
      checkedAt: nowIso,
    };
    this.healthByProvider.set(outcome.providerId, next);
    return next;
  }

  public getHealth(providerId: string): ProviderHealthSnapshot {
    const now = Date.now();
    const live = this.get(providerId);
    const kind = this.getProviderKind(providerId);
    const existing = this.healthByProvider.get(providerId);
    const configured = Boolean(live?.isConfigured());

    if (existing) {
      // Automatically lift expired rate-limit / cooldown windows
      if (existing.rateLimitedUntil && Date.parse(existing.rateLimitedUntil) <= now) {
        const recovered: ProviderHealthSnapshot = {
          ...existing,
          state: configured ? "HEALTHY" : "UNCONFIGURED",
          available: configured,
          rateLimitedUntil: null,
          consecutiveFailures: 0,
          lastError: configured ? null : "Provider credentials not configured",
          checkedAt: new Date(now).toISOString(),
        };
        this.healthByProvider.set(providerId, recovered);
        return recovered;
      }
      // Recover immediately if credentials were added after initial UNCONFIGURED snapshot
      if (existing.state === "UNCONFIGURED" && !existing.rateLimitedUntil && configured) {
        const recovered: ProviderHealthSnapshot = {
          ...existing,
          state: "HEALTHY",
          available: true,
          consecutiveFailures: 0,
          lastError: null,
          checkedAt: new Date(now).toISOString(),
        };
        this.healthByProvider.set(providerId, recovered);
        return recovered;
      }
      // Reflect removed credentials immediately
      if (existing.state === "HEALTHY" && live && !configured) {
        const unconfigured: ProviderHealthSnapshot = {
          ...existing,
          state: "UNCONFIGURED",
          available: false,
          lastError: "Provider credentials not configured",
          checkedAt: new Date(now).toISOString(),
        };
        this.healthByProvider.set(providerId, unconfigured);
        return unconfigured;
      }
      return existing;
    }

    return {
      providerId,
      providerKind: kind,
      state: configured ? "HEALTHY" : "UNCONFIGURED",
      available: configured,
      latencyMs: null,
      modelsCount: null,
      consecutiveFailures: 0,
      rateLimitedUntil: null,
      lastError: configured ? null : "Provider not configured",
      checkedAt: new Date(now).toISOString(),
    };
  }

  public listHealthSnapshots(): ProviderHealthSnapshot[] {
    return this.list().map((p) => this.getHealth(p.id));
  }

  public async probeHealth(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<ProviderHealthSnapshot> {
    const live = this.get(providerId);
    const kind = this.getProviderKind(providerId);
    const nowIso = new Date().toISOString();

    if (!live) {
      const snap: ProviderHealthSnapshot = {
        providerId,
        providerKind: kind,
        state: "UNAVAILABLE",
        available: false,
        latencyMs: null,
        modelsCount: null,
        consecutiveFailures: 1,
        rateLimitedUntil: null,
        lastError: `Provider '${providerId}' is not registered`,
        checkedAt: nowIso,
      };
      this.healthByProvider.set(providerId, snap);
      return snap;
    }

    if (!live.isConfigured()) {
      const snap: ProviderHealthSnapshot = {
        providerId,
        providerKind: kind,
        state: "UNCONFIGURED",
        available: false,
        latencyMs: null,
        modelsCount: 0,
        consecutiveFailures: 0,
        rateLimitedUntil: null,
        lastError: "Provider credentials not configured",
        checkedAt: nowIso,
      };
      this.healthByProvider.set(providerId, snap);
      return snap;
    }

    // Never make outbound network probes for paid cloud providers when allowPaidProviders=false
    if (this.isPaidProvider(providerId) && !this.gateway.isPaidAllowed()) {
      const existing = this.healthByProvider.get(providerId);
      if (
        existing?.state === "RATE_LIMITED" &&
        existing.rateLimitedUntil &&
        Date.parse(existing.rateLimitedUntil) > Date.now()
      ) {
        return existing;
      }
      const snap: ProviderHealthSnapshot = {
        providerId,
        providerKind: kind,
        state: "UNAVAILABLE",
        available: false,
        latencyMs: null,
        modelsCount: null,
        consecutiveFailures: existing?.consecutiveFailures ?? 0,
        rateLimitedUntil: existing?.rateLimitedUntil ?? null,
        lastError: "Paid/cloud probe blocked because allowPaidProviders is false",
        checkedAt: nowIso,
      };
      this.healthByProvider.set(providerId, snap);
      return snap;
    }

    if (typeof live.checkHealth === "function") {
      const prev = this.healthByProvider.get(providerId);
      try {
        const res = await live.checkHealth(signal);
        const snap: ProviderHealthSnapshot = isHealthSnapshot(res)
          ? {
              ...res,
              consecutiveFailures: res.available
                ? 0
                : Math.max(res.consecutiveFailures, (prev?.consecutiveFailures ?? 0) + 1),
              rateLimitedUntil: res.available
                ? null
                : (res.rateLimitedUntil ?? prev?.rateLimitedUntil ?? null),
            }
          : {
              providerId,
              providerKind: kind,
              state: res.available ? "HEALTHY" : "UNAVAILABLE",
              available: res.available,
              latencyMs: res.latencyMs,
              modelsCount: res.modelsCount,
              consecutiveFailures: res.available ? 0 : (prev?.consecutiveFailures ?? 0) + 1,
              rateLimitedUntil: res.available ? null : (prev?.rateLimitedUntil ?? null),
              lastError: res.error,
              checkedAt: res.checkedAt,
            };
        this.healthByProvider.set(providerId, snap);
        return snap;
      } catch (error) {
        const norm = normalizeProviderError(error, providerId);
        const snap: ProviderHealthSnapshot = {
          providerId,
          providerKind: kind,
          state: norm.code === "RATE_LIMITED" ? "RATE_LIMITED" : "UNAVAILABLE",
          available: false,
          latencyMs: null,
          modelsCount: prev?.modelsCount ?? null,
          consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
          rateLimitedUntil: norm.retryAfterMs
            ? new Date(Date.now() + norm.retryAfterMs).toISOString()
            : (prev?.rateLimitedUntil ?? null),
          lastError: norm.message,
          checkedAt: nowIso,
        };
        this.healthByProvider.set(providerId, snap);
        return snap;
      }
    }

    return this.getHealth(providerId);
  }

  public async discoverModels(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<ModelCatalogEntry[]> {
    const live = this.get(providerId);
    if (!live?.isConfigured()) return [];
    if (this.isPaidProvider(providerId) && !this.gateway.isPaidAllowed()) {
      return [];
    }
    if (typeof live.listAvailableModels === "function") {
      try {
        return await live.listAvailableModels(signal);
      } catch {
        return [];
      }
    }
    return [];
  }
}
