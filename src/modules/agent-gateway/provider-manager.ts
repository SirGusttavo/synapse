import { z } from "zod";
import { AgentProviderError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  ProviderConfigRecord,
  ProviderHealthReport,
  ProviderModelInfo,
} from "../../kernel/stage3-types.js";
import type { IProviderConfigRepository } from "../../storage/index.js";
import {
  type CredentialVault,
  isReservedInternalCredentialKey,
} from "../security/credential-vault.js";
import { redactText } from "../security/redactor.js";
import type { AgentGateway } from "./gateway.js";
import { AnthropicProvider, DEFAULT_ANTHROPIC_BASE_URL } from "./providers/anthropic.provider.js";
import { ProviderCredentialResolver } from "./providers/credential-resolver.js";
import { GeminiProvider } from "./providers/gemini.provider.js";
import { isLoopbackUrl, validateProviderBaseUrl } from "./providers/local-http.js";
import { DEFAULT_META_BASE_URL, MetaProvider } from "./providers/meta.provider.js";
import { DEFAULT_OLLAMA_BASE_URL, OllamaProvider } from "./providers/ollama.provider.js";
import { DEFAULT_OPENAI_BASE_URL, OpenAIProvider } from "./providers/openai.provider.js";
import { OpenAICompatibleProvider } from "./providers/openai-compatible.provider.js";
import type { IAgentProvider } from "./types.js";

export const SaveProviderConfigSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, "Provider ID must use alphanumeric, '.', '_' or '-'"),
    type: z.enum(["gemini", "openai", "anthropic", "meta", "ollama", "openai-compatible"]),
    displayName: z.string().trim().min(1).max(120),
    baseUrl: z.string().trim().max(500).nullable().optional(),
    defaultModel: z.string().trim().max(120).nullable().optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional().default(30_000),
    enabled: z.boolean().optional().default(true),
    isDefault: z.boolean().optional().default(false),
    credentialRef: z
      .string()
      .trim()
      .max(96)
      .regex(/^[a-zA-Z0-9._:-]+$/, "credentialRef must use alphanumeric, '.', '_', ':' or '-'")
      .nullable()
      .optional(),
    allowRemote: z.boolean().optional().default(false),
  })
  .strict();

export type SaveProviderConfigInput = z.input<typeof SaveProviderConfigSchema>;

export interface ProviderManagerOptions {
  repository: IProviderConfigRepository;
  gateway: AgentGateway;
  credentialVault?: CredentialVault;
  eventBus?: SynapseEventBus;
  defaultModel?: string;
}

/**
 * Manages persisted non-secret provider configurations, instantiates local adapters
 * (Ollama, OpenAI-compatible), verifies live availability/models, and syncs active
 * adapters into AgentGateway without ever performing silent fallback to paid APIs.
 */
export class ProviderManager {
  private readonly repository: IProviderConfigRepository;
  private readonly gateway: AgentGateway;
  private readonly credentialResolver: ProviderCredentialResolver;
  private readonly eventBus?: SynapseEventBus;
  private readonly fallbackDefaultModel: string;

  constructor(options: ProviderManagerOptions) {
    this.repository = options.repository;
    this.gateway = options.gateway;
    this.credentialResolver = new ProviderCredentialResolver({
      credentialVault: options.credentialVault,
    });
    this.eventBus = options.eventBus;
    this.fallbackDefaultModel = options.defaultModel ?? "gemini-3.8-flash";
    this.hydrateSavedProviders();
  }

  private hydrateSavedProviders(): void {
    const saved = this.repository.list();
    for (const cfg of saved) {
      if (!cfg.enabled) {
        continue;
      }
      const adapter = this.buildAdapter(cfg);
      if (adapter) {
        this.gateway.registerProvider(adapter);
      }
    }
  }

  private buildAdapter(cfg: ProviderConfigRecord): IAgentProvider | null {
    const allowRemote = cfg.metadata.allowRemote === true;
    if (cfg.type === "ollama") {
      return new OllamaProvider({
        id: cfg.id,
        displayName: cfg.displayName,
        baseUrl: cfg.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
        timeoutMs: cfg.timeoutMs,
        allowRemote,
      });
    }
    if (cfg.type === "openai-compatible" && cfg.baseUrl) {
      return new OpenAICompatibleProvider({
        id: cfg.id,
        displayName: cfg.displayName,
        baseUrl: cfg.baseUrl,
        timeoutMs: cfg.timeoutMs,
        allowRemote,
        resolveApiKey: cfg.credentialRef
          ? this.credentialResolver.createKeyAccessor("openai-compatible", cfg.credentialRef)
          : undefined,
      });
    }
    if (cfg.type === "openai") {
      return new OpenAIProvider({
        id: cfg.id,
        displayName: cfg.displayName,
        baseUrl: cfg.baseUrl ?? DEFAULT_OPENAI_BASE_URL,
        timeoutMs: cfg.timeoutMs,
        resolveApiKey: this.credentialResolver.createKeyAccessor("openai", cfg.credentialRef),
        hasApiKey: this.credentialResolver.createConfiguredChecker("openai", cfg.credentialRef),
      });
    }
    if (cfg.type === "anthropic") {
      return new AnthropicProvider({
        id: cfg.id,
        displayName: cfg.displayName,
        baseUrl: cfg.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
        timeoutMs: cfg.timeoutMs,
        resolveApiKey: this.credentialResolver.createKeyAccessor("anthropic", cfg.credentialRef),
        hasApiKey: this.credentialResolver.createConfiguredChecker("anthropic", cfg.credentialRef),
      });
    }
    if (cfg.type === "meta") {
      return new MetaProvider({
        id: cfg.id,
        displayName: cfg.displayName,
        baseUrl: cfg.baseUrl ?? DEFAULT_META_BASE_URL,
        timeoutMs: cfg.timeoutMs,
        allowRemote,
        resolveApiKey: this.credentialResolver.createKeyAccessor("meta", cfg.credentialRef),
        hasApiKey: this.credentialResolver.createConfiguredChecker("meta", cfg.credentialRef),
      });
    }
    if (cfg.type === "gemini") {
      return new GeminiProvider({
        id: cfg.id,
        displayName: cfg.displayName,
        resolveApiKey: this.credentialResolver.createKeyAccessor("gemini", cfg.credentialRef),
        hasApiKey: this.credentialResolver.createConfiguredChecker("gemini", cfg.credentialRef),
      });
    }
    return null;
  }

  public listProviders(): ProviderConfigRecord[] {
    const persisted = this.repository.list();
    const byId = new Map<string, ProviderConfigRecord>(persisted.map((p) => [p.id, p]));

    // Surface built-in registered gateway providers (e.g. gemini or injected mock) even before DB customization
    const now = new Date().toISOString();
    for (const live of this.gateway.listProviders()) {
      if (!byId.has(live.id)) {
        byId.set(live.id, {
          id: live.id,
          type:
            live.id === "gemini" ||
            live.id === "openai" ||
            live.id === "anthropic" ||
            live.id === "meta"
              ? live.id
              : live.id === "ollama"
                ? "ollama"
                : "openai-compatible",
          displayName: live.displayName,
          baseUrl: null,
          defaultModel: live.id === "gemini" ? this.fallbackDefaultModel : null,
          timeoutMs: 30_000,
          enabled: true,
          isDefault:
            persisted.every((p) => !p.isDefault) && live.id === this.gateway.getProvider().id,
          credentialRef: null,
          metadata: {
            builtIn: true,
            locality: live.metadata.locality,
            costClass: live.metadata.costClass,
            configured: live.isConfigured(),
          },
          lastHealth: {
            providerId: live.id,
            available: live.isConfigured(),
            checkedAt: now,
            latencyMs: null,
            modelsCount: null,
            error: live.isConfigured() ? null : "Provider credential not configured",
          },
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    return [...byId.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  public getProviderConfig(id: string): ProviderConfigRecord | null {
    return this.listProviders().find((p) => p.id === id) ?? null;
  }

  public saveProvider(input: SaveProviderConfigInput): ProviderConfigRecord {
    const parsed = SaveProviderConfigSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid provider configuration", {
        details: { issues: parsed.error.issues },
      });
    }

    const d = parsed.data;
    if (d.credentialRef && isReservedInternalCredentialKey(d.credentialRef)) {
      throw new ValidationError(
        `Credential reference '${d.credentialRef}' targets a reserved internal vault key and cannot be bound to a provider`,
      );
    }
    let normalizedUrl: string | null = null;
    if (d.type === "ollama") {
      normalizedUrl = validateProviderBaseUrl(d.baseUrl ?? DEFAULT_OLLAMA_BASE_URL, d.allowRemote, {
        requireHttpsForRemote: true,
      });
    } else if (d.type === "openai") {
      if (!d.baseUrl || d.baseUrl.replace(/\/+$/, "") === DEFAULT_OPENAI_BASE_URL) {
        normalizedUrl = DEFAULT_OPENAI_BASE_URL;
      } else {
        normalizedUrl = validateProviderBaseUrl(d.baseUrl, d.allowRemote, {
          requireHttpsForRemote: true,
        });
      }
    } else if (d.type === "anthropic") {
      if (!d.baseUrl || d.baseUrl.replace(/\/+$/, "") === DEFAULT_ANTHROPIC_BASE_URL) {
        normalizedUrl = DEFAULT_ANTHROPIC_BASE_URL;
      } else {
        normalizedUrl = validateProviderBaseUrl(d.baseUrl, d.allowRemote, {
          requireHttpsForRemote: true,
        });
      }
    } else if (d.type === "meta") {
      if (
        !d.baseUrl ||
        d.baseUrl.replace(/\/+$/, "") === DEFAULT_META_BASE_URL ||
        d.baseUrl.replace(/\/+$/, "") === `${DEFAULT_META_BASE_URL}/v1`
      ) {
        normalizedUrl = DEFAULT_META_BASE_URL;
      } else {
        normalizedUrl = validateProviderBaseUrl(d.baseUrl, d.allowRemote, {
          requireHttpsForRemote: true,
        });
      }
    } else if (d.type === "openai-compatible") {
      if (!d.baseUrl) {
        throw new ValidationError("baseUrl is required for openai-compatible providers");
      }
      normalizedUrl = validateProviderBaseUrl(d.baseUrl, d.allowRemote, {
        requireHttpsForRemote: Boolean(d.credentialRef),
      });
    }

    const existing = this.repository.findById(d.id);
    const now = new Date().toISOString();
    const record: ProviderConfigRecord = {
      id: d.id,
      type: d.type,
      displayName: redactText(d.displayName),
      baseUrl: normalizedUrl,
      defaultModel:
        d.defaultModel !== undefined ? d.defaultModel : (existing?.defaultModel ?? null),
      timeoutMs: d.timeoutMs,
      enabled: d.enabled,
      isDefault: d.isDefault,
      credentialRef:
        d.credentialRef !== undefined ? d.credentialRef : (existing?.credentialRef ?? null),
      metadata: {
        ...(existing?.metadata ?? {}),
        allowRemote: d.allowRemote,
      },
      lastHealth: existing?.lastHealth ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.repository.upsert(record);
    if (record.enabled) {
      const adapter = this.buildAdapter(record);
      if (adapter) {
        this.gateway.registerProvider(adapter);
      }
      if (record.isDefault) {
        try {
          this.gateway.setDefaultProvider(record.id);
        } catch {
          // Built-in provider may already be registered under a different lifecycle
        }
      }
    } else {
      this.gateway.unregisterProvider(record.id);
    }
    this.eventBus?.emit("provider:updated", record);
    return record;
  }

  public setDefaultProvider(id: string, defaultModel?: string | null): ProviderConfigRecord {
    const existing = this.repository.findById(id);
    if (!existing) {
      const live = this.getProviderConfig(id);
      if (!live) {
        throw new AgentProviderError(`Provider '${id}' not found`, { details: { providerId: id } });
      }
      const persisted: ProviderConfigRecord = {
        ...live,
        defaultModel: defaultModel !== undefined ? defaultModel : live.defaultModel,
        isDefault: true,
        updatedAt: new Date().toISOString(),
      };
      this.repository.upsert(persisted);
      if (persisted.enabled) {
        const adapter = this.buildAdapter(persisted);
        if (adapter) {
          this.gateway.registerProvider(adapter);
        }
        try {
          this.gateway.setDefaultProvider(persisted.id);
        } catch {
          // Ignore if provider has no live adapter registered
        }
      }
      this.eventBus?.emit("provider:updated", persisted);
      return persisted;
    }

    const updated = this.repository.setDefault(id);
    const finalRecord: ProviderConfigRecord =
      defaultModel !== undefined
        ? {
            ...updated,
            defaultModel,
            updatedAt: new Date().toISOString(),
          }
        : updated;
    if (defaultModel !== undefined) {
      this.repository.upsert(finalRecord);
    }
    if (finalRecord.enabled) {
      const adapter = this.buildAdapter(finalRecord);
      if (adapter) {
        this.gateway.registerProvider(adapter);
      }
      try {
        this.gateway.setDefaultProvider(finalRecord.id);
      } catch {
        // Ignore if provider has no live adapter registered
      }
    }
    this.eventBus?.emit("provider:updated", finalRecord);
    return finalRecord;
  }

  public removeProvider(id: string): boolean {
    if (id === "gemini" || id === "openai" || id === "anthropic" || id === "meta") {
      throw new ValidationError(`Built-in '${id}' provider cannot be deleted; disable it instead`);
    }
    const deleted = this.repository.delete(id);
    if (deleted) {
      this.gateway.unregisterProvider(id);
    }
    return deleted;
  }

  public async testProvider(
    id: string,
    signal?: AbortSignal,
    opts?: { silent?: boolean },
  ): Promise<ProviderHealthReport> {
    const cfg = this.getProviderConfig(id);
    if (!cfg) {
      throw new AgentProviderError(`Provider '${id}' not found`, { details: { providerId: id } });
    }

    const isRemoteLocalAdapter =
      (cfg.type === "ollama" || cfg.type === "openai-compatible") &&
      Boolean(cfg.baseUrl) &&
      !isLoopbackUrl(cfg.baseUrl as string);
    const isCloudType =
      cfg.type === "gemini" ||
      cfg.type === "openai" ||
      cfg.type === "anthropic" ||
      cfg.type === "meta";

    let report: ProviderHealthReport;
    if ((isCloudType || isRemoteLocalAdapter) && !this.gateway.isPaidAllowed()) {
      const live = this.gateway.listProviders().find((p) => p.id === id);
      const configured = live?.isConfigured() ?? false;
      report = {
        providerId: id,
        available: false,
        checkedAt: new Date().toISOString(),
        latencyMs: null,
        modelsCount: null,
        error: configured
          ? "Outbound probe blocked because allowPaidProviders is false"
          : "Provider is not configured (no remote API call executed while allowPaidProviders is false)",
      };
    } else if (cfg.type === "ollama") {
      const adapter = this.buildAdapter(cfg) as OllamaProvider;
      report = await adapter.checkHealth(signal);
    } else if (cfg.type === "openai-compatible" && cfg.baseUrl) {
      const adapter = this.buildAdapter(cfg) as OpenAICompatibleProvider;
      report = await adapter.checkHealth(signal);
    } else if (cfg.type === "openai" || cfg.type === "anthropic" || cfg.type === "meta") {
      const adapter = this.buildAdapter(cfg) as OpenAIProvider | AnthropicProvider | MetaProvider;
      const snap = await adapter.checkHealth(signal);
      report = {
        providerId: id,
        available: snap.available,
        checkedAt: snap.checkedAt,
        latencyMs: snap.latencyMs,
        modelsCount: snap.modelsCount,
        error: snap.lastError,
      };
    } else {
      // Built-in Gemini or mock provider: report configuration status WITHOUT making any paid API call
      const live = this.gateway.listProviders().find((p) => p.id === id);
      const configured = live?.isConfigured() ?? false;
      report = {
        providerId: id,
        available: configured,
        checkedAt: new Date().toISOString(),
        latencyMs: 0,
        modelsCount: configured ? 1 : 0,
        error: configured
          ? null
          : "Provider is not configured (no paid API call executed during local health check)",
      };
    }

    if (this.repository.findById(id)) {
      this.repository.updateHealth(id, report);
      if (!opts?.silent) {
        const refreshed = this.repository.findById(id);
        if (refreshed) {
          this.eventBus?.emit("provider:updated", refreshed);
        }
      }
    }
    return report;
  }

  public async listModels(id: string, signal?: AbortSignal): Promise<ProviderModelInfo[]> {
    const cfg = this.getProviderConfig(id);
    if (!cfg) {
      throw new AgentProviderError(`Provider '${id}' not found`, { details: { providerId: id } });
    }

    const isRemoteLocalAdapter =
      (cfg.type === "ollama" || cfg.type === "openai-compatible") &&
      Boolean(cfg.baseUrl) &&
      !isLoopbackUrl(cfg.baseUrl as string);
    if (isRemoteLocalAdapter && !this.gateway.isPaidAllowed()) {
      return [];
    }

    if (cfg.type === "ollama") {
      const adapter = this.buildAdapter(cfg) as OllamaProvider;
      return adapter.listModels(signal);
    }
    if (cfg.type === "openai-compatible" && cfg.baseUrl) {
      const adapter = this.buildAdapter(cfg) as OpenAICompatibleProvider;
      return adapter.listModels(signal);
    }

    if (cfg.type === "openai" || cfg.type === "anthropic" || cfg.type === "meta") {
      if (!this.gateway.isPaidAllowed()) {
        return [];
      }
      const adapter = this.buildAdapter(cfg) as OpenAIProvider | AnthropicProvider | MetaProvider;
      if (!adapter.isConfigured()) {
        return [];
      }
      const discovered = await adapter.listAvailableModels(signal);
      return discovered.map((m) => ({
        id: m.id,
        name: m.displayName,
        family: m.family,
        parameterSize: null,
        sizeBytes: null,
        capabilities: {
          chat: !m.capabilities.supportsEmbeddings,
          streaming: m.capabilities.supportsStreaming,
          toolCalling: m.capabilities.supportsToolCalling,
          structuredOutput: m.capabilities.supportsStructuredOutput,
          contextWindow: m.capabilities.contextWindowTokens,
          multimodal: m.capabilities.supportsVision || m.capabilities.supportsAudio,
          verified: true,
        },
      }));
    }

    // For Gemini, return configured default model metadata honestly without making paid network calls
    const modelId = cfg.defaultModel ?? this.fallbackDefaultModel;
    return [
      {
        id: modelId,
        name: modelId,
        family: "gemini",
        parameterSize: null,
        sizeBytes: null,
        capabilities: {
          chat: true,
          streaming: false,
          toolCalling: true,
          structuredOutput: true,
          contextWindow: null,
          multimodal: false,
          verified: false,
        },
      },
    ];
  }
}
