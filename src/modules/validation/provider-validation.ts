import crypto from "node:crypto";
import type {
  CostClassification,
  EvidenceConfidenceLevel,
  ProviderCapabilitySupportState,
  ProviderCompatibilityRecord,
  ProviderKind,
  ProviderLocalityClass,
  ProviderValidationCheckItem,
  ProviderValidationOutcomeStatus,
  ProviderValidationResult,
  ProviderValidationRunReport,
  RealProviderValidationOptions,
} from "../../kernel/index.js";
import type { IStage73Repository } from "../../storage/index.js";
import type { AgentGateway, ProviderManager, ProviderRegistry } from "../agent-gateway/index.js";
import { isLoopbackUrl } from "../agent-gateway/providers/local-http.js";
import type {
  AiExecutionEngine,
  AiResourceAccountingService,
  ModelCatalog,
  ModelRouter,
} from "../ai-intelligence/index.js";
import { estimateCostForModel } from "../ai-intelligence/index.js";
import type { AuditService } from "../audit/index.js";
import { redactText } from "../security/redactor.js";

const DEFAULT_MAX_TOKENS = 2_000;
const DEFAULT_MAX_REQUESTS = 8;
const MAX_SAFE_CONCURRENCY = 2;

export interface ProviderValidationServiceOptions {
  providerRegistry: ProviderRegistry;
  providerManager?: ProviderManager;
  gateway: AgentGateway;
  modelCatalog: ModelCatalog;
  modelRouter: ModelRouter;
  executionEngine: AiExecutionEngine;
  accounting: AiResourceAccountingService;
  repository?: IStage73Repository;
  auditService?: AuditService;
}

export class ProviderValidationService {
  private readonly providerRegistry: ProviderRegistry;
  private readonly providerManager?: ProviderManager;
  private readonly gateway: AgentGateway;
  private readonly modelCatalog: ModelCatalog;
  private readonly modelRouter: ModelRouter;
  private readonly executionEngine: AiExecutionEngine;
  private readonly accounting: AiResourceAccountingService;
  private readonly repository?: IStage73Repository;
  private readonly auditService?: AuditService;

  constructor(options: ProviderValidationServiceOptions) {
    this.providerRegistry = options.providerRegistry;
    this.providerManager = options.providerManager;
    this.gateway = options.gateway;
    this.modelCatalog = options.modelCatalog;
    this.modelRouter = options.modelRouter;
    this.executionEngine = options.executionEngine;
    this.accounting = options.accounting;
    this.repository = options.repository;
    this.auditService = options.auditService;
  }

  public listCompatibilityMatrix(filter?: {
    providerId?: string;
    locality?: ProviderLocalityClass;
  }): ProviderCompatibilityRecord[] {
    if (!this.repository) {
      return [];
    }
    return this.repository.listCompatibility(filter);
  }

  public async validateProviders(
    options: RealProviderValidationOptions = {},
  ): Promise<ProviderValidationRunReport> {
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    const allowPaidProviders = this.gateway.isPaidAllowed();
    const optInLivePaid = options.optInLivePaid === true;
    const optInLiveLocal = options.optInLiveLocal === true;
    const maxTokens = Math.max(200, Math.min(20_000, options.maxTokens ?? DEFAULT_MAX_TOKENS));
    const maxRequests = Math.max(1, Math.min(20, options.maxRequests ?? DEFAULT_MAX_REQUESTS));
    const maxConcurrency = Math.max(1, Math.min(MAX_SAFE_CONCURRENCY, options.maxConcurrency ?? 1));
    const maxCostUsd =
      options.maxCostUsd !== undefined &&
      Number.isFinite(options.maxCostUsd) &&
      options.maxCostUsd > 0
        ? options.maxCostUsd
        : null;

    const targetIds =
      options.providerIds && options.providerIds.length > 0
        ? [...new Set(options.providerIds)]
        : this.providerRegistry.list().map((p) => p.id);

    const budgetState = {
      requestsExecuted: 0,
      tokensUsed: 0,
      knownCostUsd: 0,
    };

    const results: ProviderValidationResult[] = [];
    for (let i = 0; i < targetIds.length; i += maxConcurrency) {
      const batch = targetIds.slice(i, i + maxConcurrency);
      const batchResults = await Promise.all(
        batch.map((providerId) =>
          this.validateSingleProvider({
            runId,
            providerId,
            allowPaidProviders,
            optInLivePaid,
            optInLiveLocal,
            maxCostUsd,
            maxTokens,
            maxRequests,
            modelOverride: options.modelOverrides?.[providerId],
            signal: options.signal,
            budgetState,
          }),
        ),
      );
      results.push(...batchResults);
    }

    const completedAt = new Date().toISOString();
    const report: ProviderValidationRunReport = {
      runId,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.now() - startMs),
      allowPaidProviders,
      optInLivePaid,
      optInLiveLocal,
      limits: {
        maxCostUsd,
        maxTokens,
        maxRequests,
        maxConcurrency,
      },
      totalRequestsExecuted: budgetState.requestsExecuted,
      totalTokensUsed: budgetState.tokensUsed,
      totalKnownCostUsd: Math.round(budgetState.knownCostUsd * 1_000_000) / 1_000_000,
      results,
    };

    this.auditService?.record({
      taskId: `provider-validate-${runId.slice(0, 12)}`,
      actor: options.actorId ?? "system",
      operation: "validation.providers.run",
      category: "system",
      workingDirectory: ".",
      policyLevel: optInLivePaid ? "HUMAN_APPROVAL" : "AUTO",
      policyDecision: optInLivePaid ? "HUMAN_APPROVAL" : "AUTO",
      approvalStatus: optInLivePaid ? "approved" : "not_required",
      status: "COMPLETED",
      exitCode: 0,
      durationMs: report.durationMs,
      input: {
        providerIds: targetIds,
        allowPaidProviders,
        optInLivePaid,
        optInLiveLocal,
        maxCostUsd,
        maxTokens,
        maxRequests,
        totalRequestsExecuted: report.totalRequestsExecuted,
        totalTokensUsed: report.totalTokensUsed,
        totalKnownCostUsd: report.totalKnownCostUsd,
      },
    });

    return report;
  }

  private resolveLocality(providerId: string): ProviderLocalityClass {
    const live = this.providerRegistry.get(providerId);
    const cfg = this.providerManager?.getProviderConfig(providerId);
    const kind = this.providerRegistry.getProviderKind(providerId);

    if (kind === "gemini" || kind === "openai" || kind === "anthropic" || kind === "meta") {
      return "CLOUD";
    }
    if (cfg?.baseUrl) {
      return isLoopbackUrl(cfg.baseUrl) ? "LOCAL" : "CLOUD";
    }
    if (live) {
      return live.metadata.locality === "local" ? "LOCAL" : "CLOUD";
    }
    return "UNKNOWN";
  }

  private async validateSingleProvider(params: {
    runId: string;
    providerId: string;
    allowPaidProviders: boolean;
    optInLivePaid: boolean;
    optInLiveLocal: boolean;
    maxCostUsd: number | null;
    maxTokens: number;
    maxRequests: number;
    modelOverride?: string;
    signal?: AbortSignal;
    budgetState: {
      requestsExecuted: number;
      tokensUsed: number;
      knownCostUsd: number;
    };
  }): Promise<ProviderValidationResult> {
    const startMs = Date.now();
    const verifiedAt = new Date().toISOString();
    const live = this.providerRegistry.get(params.providerId);
    const kind: ProviderKind = this.providerRegistry.getProviderKind(params.providerId);
    const locality = this.resolveLocality(params.providerId);
    const isPaid = this.providerRegistry.isPaidProvider(params.providerId) || locality !== "LOCAL";

    const catalogModels = this.modelCatalog.listModels({
      providerId: params.providerId,
      enabledOnly: true,
    });
    const selectedModel =
      (params.modelOverride
        ? this.modelCatalog.getModel(params.providerId, params.modelOverride)
        : undefined) ?? catalogModels[0];
    const modelId = params.modelOverride ?? selectedModel?.id ?? "default";
    const contextWindowTokens = selectedModel?.capabilities.contextWindowTokens ?? null;
    const contextWindowSource = selectedModel
      ? `catalog:${selectedModel.source}`
      : "unknown:not_in_catalog";

    const checks: ProviderValidationCheckItem[] = [];

    // 1. Registered provider check
    if (!live) {
      const compatibilityRecord: ProviderCompatibilityRecord = {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        authentication: "NOT_VERIFIED",
        generation: "NOT_VERIFIED",
        streaming: "NOT_VERIFIED",
        toolCalling: "NOT_VERIFIED",
        cancellation: "NOT_VERIFIED",
        contextWindowTokens,
        contextWindowSource,
        inputTokens: null,
        outputTokens: null,
        latencyMs: null,
        costUsd: null,
        costStatus: isPaid ? "UNKNOWN" : "FREE_LOCAL",
        locality,
        lastVerifiedAt: verifiedAt,
        evidence: `run:${params.runId}:provider_not_registered`,
        confidence: "HIGH",
      };
      this.repository?.upsertCompatibility(compatibilityRecord);
      checks.push({
        check: "AVAILABILITY",
        state: "TEMPORARILY_UNAVAILABLE",
        passed: false,
        latencyMs: null,
        detail: `Provider '${params.providerId}' is not registered in ProviderRegistry`,
      });
      return {
        providerId: params.providerId,
        providerKind: kind,
        modelId: null,
        locality,
        isPaid,
        credentialStatus: isPaid ? "MISSING" : "NOT_REQUIRED",
        outcome: "PROVIDER_UNAVAILABLE",
        checks,
        compatibilityRecord,
        tokensUsed: 0,
        knownCostUsd: null,
        costStatus: compatibilityRecord.costStatus,
        durationMs: Math.max(0, Date.now() - startMs),
        summary: `Provider '${params.providerId}' is not registered.`,
        verifiedAt,
      };
    }

    // 2. Credential presence check (NEVER logs or exposes raw secrets)
    const configured = live.isConfigured();
    const credentialStatus: ProviderValidationResult["credentialStatus"] =
      locality === "LOCAL" && (kind === "ollama" || kind === "openai-compatible")
        ? "NOT_REQUIRED"
        : configured
          ? "PRESENT"
          : "MISSING";

    if (credentialStatus === "MISSING") {
      checks.push({
        check: "AUTHENTICATION",
        state: "REQUIRES_CREDENTIALS",
        passed: false,
        latencyMs: null,
        detail: `No API key configured for '${params.providerId}' in CredentialVault or environment`,
      });
      const compatibilityRecord: ProviderCompatibilityRecord = {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        authentication: "REQUIRES_CREDENTIALS",
        generation: "REQUIRES_CREDENTIALS",
        streaming: live.metadata.capabilities.supportsStreaming
          ? "REQUIRES_CREDENTIALS"
          : "UNSUPPORTED",
        toolCalling: live.metadata.capabilities.supportsToolCalling
          ? "REQUIRES_CREDENTIALS"
          : "UNSUPPORTED",
        cancellation: "NOT_VERIFIED",
        contextWindowTokens,
        contextWindowSource,
        inputTokens: null,
        outputTokens: null,
        latencyMs: null,
        costUsd: null,
        costStatus: "UNKNOWN",
        locality,
        lastVerifiedAt: verifiedAt,
        evidence: `run:${params.runId}:missing_credentials`,
        confidence: "HIGH",
      };
      this.repository?.upsertCompatibility(compatibilityRecord);
      return {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        locality,
        isPaid,
        credentialStatus,
        outcome: "MISSING_CREDENTIALS",
        checks,
        compatibilityRecord,
        tokensUsed: 0,
        knownCostUsd: null,
        costStatus: "UNKNOWN",
        durationMs: Math.max(0, Date.now() - startMs),
        summary: `Provider '${params.providerId}' requires credentials before live validation.`,
        verifiedAt,
      };
    }

    // 3. Financial & authorization safety gates (fail-closed)
    if (isPaid && (!params.allowPaidProviders || !params.optInLivePaid)) {
      const reason = !params.allowPaidProviders
        ? "allowPaidProviders is false; live cloud validation blocked fail-closed"
        : "Explicit optInLivePaid=true is required before executing live paid validation";
      checks.push({
        check: "REQUEST_LIMITS",
        state: "NOT_VERIFIED",
        passed: null,
        latencyMs: null,
        detail: reason,
      });
      const compatibilityRecord: ProviderCompatibilityRecord = {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        authentication: "NOT_VERIFIED",
        generation: "NOT_VERIFIED",
        streaming: live.metadata.capabilities.supportsStreaming ? "NOT_VERIFIED" : "UNSUPPORTED",
        toolCalling: live.metadata.capabilities.supportsToolCalling
          ? "NOT_VERIFIED"
          : "UNSUPPORTED",
        cancellation: "NOT_VERIFIED",
        contextWindowTokens,
        contextWindowSource,
        inputTokens: null,
        outputTokens: null,
        latencyMs: null,
        costUsd: null,
        costStatus: "UNKNOWN",
        locality,
        lastVerifiedAt: verifiedAt,
        evidence: `run:${params.runId}:test_not_authorized`,
        confidence: "LOW",
      };
      this.repository?.upsertCompatibility(compatibilityRecord);
      return {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        locality,
        isPaid,
        credentialStatus,
        outcome: "TEST_NOT_AUTHORIZED",
        checks,
        compatibilityRecord,
        tokensUsed: 0,
        knownCostUsd: null,
        costStatus: "UNKNOWN",
        durationMs: Math.max(0, Date.now() - startMs),
        summary: reason,
        verifiedAt,
      };
    }

    // 4. Verifiable budget gate for paid live tests: if budget cannot be verified, block!
    if (isPaid) {
      const estimatedCheck = selectedModel
        ? estimateCostForModel(selectedModel, 300, 150, false)
        : { estimatedCostUsd: null, costStatus: "UNKNOWN" as CostClassification };
      const budgetUnverifiable =
        params.maxCostUsd === null ||
        estimatedCheck.costStatus !== "KNOWN" ||
        estimatedCheck.estimatedCostUsd === null ||
        params.budgetState.knownCostUsd + estimatedCheck.estimatedCostUsd > params.maxCostUsd;

      if (budgetUnverifiable) {
        const detail =
          params.maxCostUsd === null
            ? "Paid live validation blocked: maxCostUsd execution budget is required"
            : estimatedCheck.costStatus !== "KNOWN"
              ? `Paid live validation blocked: pricing for '${params.providerId}/${modelId}' is UNKNOWN (cannot verify maxCostUsd=${params.maxCostUsd})`
              : `Paid live validation blocked: projected spend exceeds maxCostUsd=${params.maxCostUsd}`;
        checks.push({
          check: "REQUEST_LIMITS",
          state: "NOT_VERIFIED",
          passed: false,
          latencyMs: null,
          detail,
        });
        const compatibilityRecord: ProviderCompatibilityRecord = {
          providerId: params.providerId,
          providerKind: kind,
          modelId,
          authentication: "NOT_VERIFIED",
          generation: "NOT_VERIFIED",
          streaming: live.metadata.capabilities.supportsStreaming ? "NOT_VERIFIED" : "UNSUPPORTED",
          toolCalling: live.metadata.capabilities.supportsToolCalling
            ? "NOT_VERIFIED"
            : "UNSUPPORTED",
          cancellation: "NOT_VERIFIED",
          contextWindowTokens,
          contextWindowSource,
          inputTokens: null,
          outputTokens: null,
          latencyMs: null,
          costUsd: null,
          costStatus: "UNKNOWN",
          locality,
          lastVerifiedAt: verifiedAt,
          evidence: `run:${params.runId}:budget_unverifiable`,
          confidence: "LOW",
        };
        this.repository?.upsertCompatibility(compatibilityRecord);
        return {
          providerId: params.providerId,
          providerKind: kind,
          modelId,
          locality,
          isPaid,
          credentialStatus,
          outcome: "BUDGET_UNVERIFIABLE",
          checks,
          compatibilityRecord,
          tokensUsed: 0,
          knownCostUsd: null,
          costStatus: "UNKNOWN",
          durationMs: Math.max(0, Date.now() - startMs),
          summary: detail,
          verifiedAt,
        };
      }
    }

    // 5. Local provider opt-in gate (do not invoke generation unless optInLiveLocal=true)
    if (!isPaid && !params.optInLiveLocal) {
      checks.push({
        check: "AVAILABILITY",
        state: "NOT_VERIFIED",
        passed: null,
        latencyMs: null,
        detail:
          "Local provider live probe skipped (pass optInLiveLocal=true to probe local daemon)",
      });
      const compatibilityRecord: ProviderCompatibilityRecord = {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        authentication: "SUPPORTED",
        generation: "NOT_VERIFIED",
        streaming: live.metadata.capabilities.supportsStreaming ? "NOT_VERIFIED" : "UNSUPPORTED",
        toolCalling: live.metadata.capabilities.supportsToolCalling
          ? "NOT_VERIFIED"
          : "UNSUPPORTED",
        cancellation: "NOT_VERIFIED",
        contextWindowTokens,
        contextWindowSource,
        inputTokens: null,
        outputTokens: null,
        latencyMs: null,
        costUsd: 0,
        costStatus: "FREE_LOCAL",
        locality,
        lastVerifiedAt: verifiedAt,
        evidence: `run:${params.runId}:local_not_opted_in`,
        confidence: "LOW",
      };
      this.repository?.upsertCompatibility(compatibilityRecord);
      return {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        locality,
        isPaid,
        credentialStatus,
        outcome: "TEST_NOT_AUTHORIZED",
        checks,
        compatibilityRecord,
        tokensUsed: 0,
        knownCostUsd: 0,
        costStatus: "FREE_LOCAL",
        durationMs: Math.max(0, Date.now() - startMs),
        summary: "Local live validation requires optInLiveLocal=true.",
        verifiedAt,
      };
    }

    // 6. Request / token cap check before executing outbound calls
    if (
      params.budgetState.requestsExecuted >= params.maxRequests ||
      params.budgetState.tokensUsed >= params.maxTokens
    ) {
      checks.push({
        check: "REQUEST_LIMITS",
        state: "NOT_VERIFIED",
        passed: false,
        latencyMs: null,
        detail: `Global validation caps reached (requests=${params.budgetState.requestsExecuted}/${params.maxRequests}, tokens=${params.budgetState.tokensUsed}/${params.maxTokens})`,
      });
      const compatibilityRecord: ProviderCompatibilityRecord = {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        authentication: "NOT_VERIFIED",
        generation: "NOT_VERIFIED",
        streaming: "NOT_VERIFIED",
        toolCalling: "NOT_VERIFIED",
        cancellation: "NOT_VERIFIED",
        contextWindowTokens,
        contextWindowSource,
        inputTokens: null,
        outputTokens: null,
        latencyMs: null,
        costUsd: isPaid ? null : 0,
        costStatus: isPaid ? "UNKNOWN" : "FREE_LOCAL",
        locality,
        lastVerifiedAt: verifiedAt,
        evidence: `run:${params.runId}:request_or_token_cap_reached`,
        confidence: "LOW",
      };
      this.repository?.upsertCompatibility(compatibilityRecord);
      return {
        providerId: params.providerId,
        providerKind: kind,
        modelId,
        locality,
        isPaid,
        credentialStatus,
        outcome: "TEST_NOT_AUTHORIZED",
        checks,
        compatibilityRecord,
        tokensUsed: 0,
        knownCostUsd: isPaid ? null : 0,
        costStatus: compatibilityRecord.costStatus,
        durationMs: Math.max(0, Date.now() - startMs),
        summary: "Validation request/token limit reached.",
        verifiedAt,
      };
    }

    // 7. Live availability & discovery probe (no automatic model download!)
    let effectiveModelId = modelId;
    const probeStart = Date.now();
    const health = await this.providerRegistry.probeHealth(params.providerId, params.signal);
    checks.push({
      check: "AVAILABILITY",
      state: health.available ? "SUPPORTED" : "TEMPORARILY_UNAVAILABLE",
      passed: health.available,
      latencyMs: health.latencyMs ?? Math.max(0, Date.now() - probeStart),
      detail: health.available
        ? `Health state=${health.state}, modelsCount=${health.modelsCount ?? "unknown"}`
        : redactText(health.lastError ?? "Provider unavailable"),
    });

    if (!health.available) {
      const authFailed =
        health.state === "UNCONFIGURED" ||
        /auth|401|403|invalid api key/i.test(health.lastError ?? "");
      const compatibilityRecord: ProviderCompatibilityRecord = {
        providerId: params.providerId,
        providerKind: kind,
        modelId: effectiveModelId,
        authentication: authFailed ? "REQUIRES_CREDENTIALS" : "NOT_VERIFIED",
        generation: "TEMPORARILY_UNAVAILABLE",
        streaming: "TEMPORARILY_UNAVAILABLE",
        toolCalling: "TEMPORARILY_UNAVAILABLE",
        cancellation: "NOT_VERIFIED",
        contextWindowTokens,
        contextWindowSource,
        inputTokens: null,
        outputTokens: null,
        latencyMs: health.latencyMs,
        costUsd: isPaid ? null : 0,
        costStatus: isPaid ? "UNKNOWN" : "FREE_LOCAL",
        locality,
        lastVerifiedAt: verifiedAt,
        evidence: `run:${params.runId}:probe_unavailable:${redactText(health.lastError ?? "unreachable").slice(0, 80)}`,
        confidence: "HIGH",
      };
      this.repository?.upsertCompatibility(compatibilityRecord);
      return {
        providerId: params.providerId,
        providerKind: kind,
        modelId: effectiveModelId,
        locality,
        isPaid,
        credentialStatus,
        outcome: authFailed ? "INVALID_CREDENTIALS" : "PROVIDER_UNAVAILABLE",
        checks,
        compatibilityRecord,
        tokensUsed: 0,
        knownCostUsd: isPaid ? null : 0,
        costStatus: compatibilityRecord.costStatus,
        durationMs: Math.max(0, Date.now() - startMs),
        summary: redactText(health.lastError ?? `Provider '${params.providerId}' unavailable`),
        verifiedAt,
      };
    }

    // 8. Model discovery (never downloads models)
    const discovered = await this.providerRegistry.discoverModels(params.providerId, params.signal);
    const enabledDiscovered = discovered.filter((m) => m.enabled);
    if (!params.modelOverride && enabledDiscovered.length > 0 && !selectedModel) {
      effectiveModelId = enabledDiscovered[0]?.id ?? effectiveModelId;
    }
    checks.push({
      check: "MODEL_DISCOVERY",
      state: discovered.length > 0 ? "SUPPORTED" : "NOT_VERIFIED",
      passed: discovered.length > 0,
      latencyMs: null,
      detail: `Discovered ${discovered.length} model(s) (${enabledDiscovered.length} enabled)`,
    });

    // 9. ModelRouter & ResourceAccounting compatibility check (offline deterministic check)
    let routerCompatState: ProviderCapabilitySupportState = "NOT_VERIFIED";
    try {
      const route = this.modelRouter.route(
        {
          mode: "MANUAL",
          manualProviderId: params.providerId,
          manualModelId: effectiveModelId,
          profile: "CLASSIFICATION",
        },
        { emitEvent: false },
      );
      routerCompatState =
        route.selected && route.providerId === params.providerId ? "SUPPORTED" : "UNSUPPORTED";
      checks.push({
        check: "MODEL_ROUTER_COMPAT",
        state: routerCompatState,
        passed: routerCompatState === "SUPPORTED",
        latencyMs: 0,
        detail: `Routed ${route.providerId ?? "none"}/${route.modelId ?? "none"} (costStatus=${route.costStatus})`,
      });
    } catch (err) {
      checks.push({
        check: "MODEL_ROUTER_COMPAT",
        state: "UNSUPPORTED",
        passed: false,
        latencyMs: 0,
        detail: redactText(err instanceof Error ? err.message : String(err)),
      });
    }

    // 10. Bounded live generation check (through AiExecutionEngine -> respects accounting & budgets)
    let generationState: ProviderCapabilitySupportState = "NOT_VERIFIED";
    let streamingState: ProviderCapabilitySupportState = live.metadata.capabilities
      .supportsStreaming
      ? "NOT_VERIFIED"
      : "UNSUPPORTED";
    let toolCallingState: ProviderCapabilitySupportState = live.metadata.capabilities
      .supportsToolCalling
      ? "NOT_VERIFIED"
      : "UNSUPPORTED";
    let cancellationState: ProviderCapabilitySupportState = "NOT_VERIFIED";
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let latencyMs: number | null = null;
    let knownCostUsd: number | null = isPaid ? null : 0;
    let costStatus: CostClassification = isPaid ? "UNKNOWN" : "FREE_LOCAL";
    let outcome: ProviderValidationOutcomeStatus = "EXECUTED_SUCCESS";
    let tokensUsed = 0;

    try {
      params.budgetState.requestsExecuted += 1;
      let streamedChunks = 0;
      const execResult = await this.executionEngine.execute({
        routingMode: "MANUAL",
        manualProviderId: params.providerId,
        manualModelId: effectiveModelId,
        profile: "CLASSIFICATION",
        systemInstruction: "Reply concisely with exact requested text.",
        prompt: "Reply with exactly: SYNAPSE_OK",
        budget: {
          maxTokensPerExecution: Math.min(1_024, params.maxTokens - params.budgetState.tokensUsed),
          ...(params.maxCostUsd !== null
            ? {
                maxCostUsdPerExecution: Math.max(
                  0.0001,
                  params.maxCostUsd - params.budgetState.knownCostUsd,
                ),
              }
            : {}),
        },
        onChunk: live.metadata.capabilities.supportsStreaming
          ? (chunk) => {
              if (chunk.type === "delta" && chunk.textDelta && chunk.textDelta.length > 0) {
                streamedChunks += 1;
              }
            }
          : undefined,
        signal: params.signal,
      });

      latencyMs = execResult.durationMs;
      inputTokens = execResult.response.usage?.inputTokens ?? execResult.accounting.inputTokens;
      outputTokens = execResult.response.usage?.outputTokens ?? execResult.accounting.outputTokens;
      tokensUsed = execResult.response.usage?.totalTokens ?? execResult.accounting.totalTokens ?? 0;
      params.budgetState.tokensUsed += tokensUsed;
      knownCostUsd = execResult.accounting.actualCostUsd;
      costStatus = execResult.accounting.costStatus;
      if (execResult.accounting.actualCostUsd !== null) {
        params.budgetState.knownCostUsd += execResult.accounting.actualCostUsd;
      }

      generationState =
        execResult.response.outputText.trim().length > 0 ? "SUPPORTED" : "UNSUPPORTED";
      if (live.metadata.capabilities.supportsStreaming) {
        streamingState = streamedChunks > 0 ? "SUPPORTED" : "UNSUPPORTED";
      }

      checks.push(
        {
          check: "AUTHENTICATION",
          state: "SUPPORTED",
          passed: true,
          latencyMs,
          detail: "Authenticated live generation succeeded",
        },
        {
          check: "TEXT_GENERATION",
          state: generationState,
          passed: generationState === "SUPPORTED",
          latencyMs,
          detail: `Received ${execResult.response.outputText.length} char(s)`,
        },
        {
          check: "STREAMING",
          state: streamingState,
          passed: streamingState === "SUPPORTED",
          latencyMs,
          detail:
            streamingState === "UNSUPPORTED"
              ? "Streaming not supported by adapter"
              : `Received ${streamedChunks} streamed delta chunk(s)`,
        },
        {
          check: "TOKEN_USAGE",
          state: inputTokens !== null || outputTokens !== null ? "SUPPORTED" : "NOT_VERIFIED",
          passed: inputTokens !== null || outputTokens !== null,
          latencyMs: null,
          detail: `input=${inputTokens ?? "unknown"}, output=${outputTokens ?? "unknown"}`,
        },
        {
          check: "RESOURCE_ACCOUNTING_COMPAT",
          state: this.accounting
            .listAccounting({ limit: 5 })
            .some((r) => r.requestId === execResult.requestId)
            ? "SUPPORTED"
            : "NOT_VERIFIED",
          passed: true,
          latencyMs: null,
          detail: `costStatus=${execResult.accounting.costStatus}, actualCostUsd=${execResult.accounting.actualCostUsd ?? "UNKNOWN"}`,
        },
      );

      // Bounded cancellation verification (pre-aborted AbortSignal — zero network spend!)
      const preAborted = new AbortController();
      preAborted.abort(new Error("Validation cancellation probe"));
      try {
        await this.executionEngine.execute({
          routingMode: "MANUAL",
          manualProviderId: params.providerId,
          manualModelId: effectiveModelId,
          profile: "CLASSIFICATION",
          systemInstruction: "Cancel probe",
          prompt: "Should not run",
          signal: preAborted.signal,
        });
        cancellationState = "UNSUPPORTED";
      } catch {
        cancellationState = "SUPPORTED";
      }
      checks.push({
        check: "CANCELLATION",
        state: cancellationState,
        passed: cancellationState === "SUPPORTED",
        latencyMs: 0,
        detail: "Pre-aborted AbortSignal rejected before network egress",
      });

      // Bounded tool-calling probe only if budget permits a second tiny request
      if (
        live.metadata.capabilities.supportsToolCalling &&
        params.budgetState.requestsExecuted < params.maxRequests &&
        params.budgetState.tokensUsed + 150 <= params.maxTokens
      ) {
        params.budgetState.requestsExecuted += 1;
        try {
          const toolRes = await this.executionEngine.execute({
            routingMode: "MANUAL",
            manualProviderId: params.providerId,
            manualModelId: effectiveModelId,
            profile: "CLASSIFICATION",
            systemInstruction: "Use the ping tool if available.",
            prompt: "Call the ping tool with message='ok'.",
            tools: [
              {
                type: "function",
                name: "ping",
                internalName: "validation.ping",
                description: "Echo a health check string",
                parameters: {
                  type: "object",
                  properties: { message: { type: "string" } },
                  required: ["message"],
                },
              },
            ],
            budget: {
              maxTokensPerExecution: Math.min(
                1_024,
                params.maxTokens - params.budgetState.tokensUsed,
              ),
              ...(params.maxCostUsd !== null
                ? {
                    maxCostUsdPerExecution: Math.max(
                      0.0001,
                      params.maxCostUsd - params.budgetState.knownCostUsd,
                    ),
                  }
                : {}),
            },
            signal: params.signal,
          });
          tokensUsed += toolRes.response.usage?.totalTokens ?? toolRes.accounting.totalTokens ?? 0;
          params.budgetState.tokensUsed +=
            toolRes.response.usage?.totalTokens ?? toolRes.accounting.totalTokens ?? 0;
          if (toolRes.accounting.actualCostUsd !== null) {
            knownCostUsd = (knownCostUsd ?? 0) + toolRes.accounting.actualCostUsd;
            params.budgetState.knownCostUsd += toolRes.accounting.actualCostUsd;
          }
          toolCallingState = toolRes.response.toolCalls.length > 0 ? "SUPPORTED" : "NOT_VERIFIED";
        } catch (toolErr) {
          toolCallingState = "UNSUPPORTED";
          checks.push({
            check: "ERROR_HANDLING",
            state: "SUPPORTED",
            passed: true,
            latencyMs: null,
            detail: `Normalized tool probe error: ${redactText(toolErr instanceof Error ? toolErr.message : String(toolErr)).slice(0, 120)}`,
          });
        }
      }
      checks.push({
        check: "TOOL_CALLING",
        state: toolCallingState,
        passed:
          toolCallingState === "SUPPORTED"
            ? true
            : toolCallingState === "UNSUPPORTED"
              ? false
              : null,
        latencyMs: null,
        detail: `Tool calling probe state=${toolCallingState}`,
      });
    } catch (error) {
      const safeErr = redactText(error instanceof Error ? error.message : String(error));
      const isAuthErr = /auth|401|403|invalid api key/i.test(safeErr);
      outcome = isAuthErr ? "INVALID_CREDENTIALS" : "EXECUTED_ERROR";
      generationState = isAuthErr ? "REQUIRES_CREDENTIALS" : "TEMPORARILY_UNAVAILABLE";
      checks.push({
        check: "ERROR_HANDLING",
        state: "SUPPORTED",
        passed: false,
        latencyMs: Math.max(0, Date.now() - startMs),
        detail: safeErr.slice(0, 160),
      });
    }

    const confidence: EvidenceConfidenceLevel = outcome === "EXECUTED_SUCCESS" ? "HIGH" : "MEDIUM";
    const compatibilityRecord: ProviderCompatibilityRecord = {
      providerId: params.providerId,
      providerKind: kind,
      modelId: effectiveModelId,
      authentication: outcome === "INVALID_CREDENTIALS" ? "REQUIRES_CREDENTIALS" : "SUPPORTED",
      generation: generationState,
      streaming: streamingState,
      toolCalling: toolCallingState,
      cancellation: cancellationState,
      contextWindowTokens,
      contextWindowSource,
      inputTokens,
      outputTokens,
      latencyMs,
      costUsd: knownCostUsd,
      costStatus,
      locality,
      lastVerifiedAt: verifiedAt,
      evidence: `run:${params.runId}:outcome=${outcome}`,
      confidence,
    };
    this.repository?.upsertCompatibility(compatibilityRecord);

    return {
      providerId: params.providerId,
      providerKind: kind,
      modelId: effectiveModelId,
      locality,
      isPaid,
      credentialStatus,
      outcome,
      checks,
      compatibilityRecord,
      tokensUsed,
      knownCostUsd,
      costStatus,
      durationMs: Math.max(0, Date.now() - startMs),
      summary: `Validated '${params.providerId}/${effectiveModelId}' (${locality}): ${outcome}`,
      verifiedAt,
    };
  }
}
