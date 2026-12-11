import crypto from "node:crypto";
import { AgentProviderError, PolicyDeniedError } from "../../kernel/errors.js";
import type {
  AiExecutionAccountingRecord,
  ExecutionBudgetConfig,
  ModelRoutingDecision,
  ModelSelectionCriteria,
  ModelTaskProfile,
  RoutingMode,
  TaskComplexityLevel,
} from "../../kernel/index.js";
import {
  type AgentGateway,
  type AgentProtocolStep,
  normalizeProviderError,
  type ProviderRegistry,
  type ProviderStreamCallback,
  type ProviderToolDeclaration,
  type ProviderTurnResponse,
} from "../agent-gateway/index.js";
import type { AuditService } from "../audit/index.js";
import { redactText } from "../security/redactor.js";
import {
  type AiResourceAccountingService,
  estimateTokensFromCharCount,
} from "./ai-resource-accounting.js";
import type { ModelCatalog } from "./model-catalog.js";
import type { ModelRouter } from "./model-selector.js";

export interface AiExecutionRequest {
  requestId?: string;
  correlationId?: string;
  projectId?: string;
  workOrderId?: string;
  workId?: string;
  taskId?: string;
  agentId?: string;
  actorId?: string;
  profile: ModelTaskProfile;
  routingMode?: RoutingMode;
  complexity?: TaskComplexityLevel;
  preferredProviderId?: string;
  preferredModelId?: string;
  manualProviderId?: string;
  manualModelId?: string;
  systemInstruction: string;
  prompt?: string;
  steps?: readonly AgentProtocolStep[];
  tools?: readonly ProviderToolDeclaration[];
  requireToolCalling?: boolean;
  requireStreaming?: boolean;
  requireStructuredOutput?: boolean;
  requireVision?: boolean;
  privacyRequired?: boolean;
  minContextTokens?: number;
  maxLatencyMs?: number;
  timeoutMs?: number;
  budget?: ExecutionBudgetConfig;
  signal?: AbortSignal;
  onChunk?: ProviderStreamCallback;
}

export interface AiExecutionResult {
  requestId: string;
  correlationId: string;
  providerId: string;
  modelId: string;
  routingDecision: ModelRoutingDecision;
  response: ProviderTurnResponse;
  accounting: AiExecutionAccountingRecord;
  fallbackUsed: boolean;
  attempts: number;
  durationMs: number;
}

export interface AiExecutionEngineOptions {
  gateway: AgentGateway;
  providerRegistry: ProviderRegistry;
  catalog: ModelCatalog;
  router: ModelRouter;
  accounting: AiResourceAccountingService;
  auditService?: AuditService;
}

/**
 * Unified AI Execution Engine enforcing ModelRouter selection, paid-provider &
 * resource budget governance, streaming, cancellation, timeout, cross-model
 * fallback, provenance tracking, and redacted audit logging.
 */
export class AiExecutionEngine {
  private readonly gateway: AgentGateway;
  private readonly providerRegistry: ProviderRegistry;
  private readonly catalog: ModelCatalog;
  private readonly router: ModelRouter;
  private readonly accounting: AiResourceAccountingService;
  private readonly auditService?: AuditService;

  constructor(options: AiExecutionEngineOptions) {
    this.gateway = options.gateway;
    this.providerRegistry = options.providerRegistry;
    this.catalog = options.catalog;
    this.router = options.router;
    this.accounting = options.accounting;
    this.auditService = options.auditService;
  }

  public cancel(requestId: string): boolean {
    return this.gateway.cancelRequest(requestId);
  }

  public cancelAll(): number {
    return this.gateway.cancelAllRequests();
  }

  public listActiveRequestIds(): string[] {
    return this.gateway.listActiveRequestIds();
  }

  public async execute(request: AiExecutionRequest): Promise<AiExecutionResult> {
    const requestId = request.requestId ?? crypto.randomUUID();
    const correlationId = request.correlationId ?? requestId;
    const routingMode: RoutingMode = request.routingMode ?? "AUTO";
    const steps: readonly AgentProtocolStep[] =
      request.steps && request.steps.length > 0
        ? request.steps
        : [
            {
              type: "user_input",
              content: [{ type: "text", text: request.prompt ?? "" }],
            },
          ];

    const promptChars =
      request.systemInstruction.length +
      steps.reduce((acc, s) => acc + JSON.stringify(s).length, 0) +
      (request.tools && request.tools.length > 0 ? JSON.stringify(request.tools).length : 0);
    const estimatedInputTokens = estimateTokensFromCharCount(promptChars);

    const criteria: ModelSelectionCriteria = {
      profile: request.profile,
      mode: routingMode,
      complexity: request.complexity,
      projectId: request.projectId,
      workOrderId: request.workOrderId,
      preferredProviderId: request.preferredProviderId,
      preferredModelId: request.preferredModelId,
      manualProviderId: request.manualProviderId,
      manualModelId: request.manualModelId,
      requireToolCalling: request.requireToolCalling ?? (request.tools?.length ?? 0) > 0,
      requireStreaming: request.requireStreaming ?? Boolean(request.onChunk),
      requireStructuredOutput: request.requireStructuredOutput,
      requireVision: request.requireVision,
      privacyRequired: request.privacyRequired,
      minContextTokens: request.minContextTokens,
      maxLatencyMs: request.maxLatencyMs,
      maxEstimatedCostUsd: request.budget?.maxCostUsdPerExecution,
      estimatedInputTokens,
    };

    const decision = this.router.route(criteria);
    if (!decision.selected || !decision.providerId || !decision.modelId) {
      if (decision.blockedByPolicy) {
        throw new PolicyDeniedError(decision.reason, {
          details: {
            requestId,
            correlationId,
            mode: routingMode,
            profile: request.profile,
          },
        });
      }
      throw new AgentProviderError(decision.reason, {
        details: {
          requestId,
          correlationId,
          mode: routingMode,
          profile: request.profile,
          normalizedCode: "PROVIDER_UNAVAILABLE",
          retryable: false,
        },
      });
    }

    const attemptedKeys = new Set<string>();
    const failedProviderIds = new Set<string>();
    let currentProviderId = decision.providerId;
    let currentModelId = decision.modelId;
    let fallbackUsed = false;
    let attempts = 0;
    const totalStart = Date.now();

    while (true) {
      attempts += 1;
      attemptedKeys.add(`${currentProviderId}::${currentModelId}`);
      const modelEntry = this.catalog.getModel(currentProviderId, currentModelId);
      const isPaidOrCloud =
        modelEntry?.isPaid === true || this.providerRegistry.isPaidProvider(currentProviderId);

      // Enforce ResourceManager policy, daily token limit, budget, and RPM quota
      let releaseSlot: (() => void) | null = null;
      try {
        this.accounting.assertExecutionAllowed({
          providerId: currentProviderId,
          model: modelEntry,
          isPaidOrCloud,
          estimatedInputTokens,
          budget: request.budget,
        });

        releaseSlot = this.accounting.acquireExecutionSlot(
          currentProviderId,
          request.budget,
          estimatedInputTokens + 500,
        );
      } catch (preFlightError) {
        // If a provider-local RPM quota blocked this candidate, try next eligible fallback provider
        const msg = preFlightError instanceof Error ? preFlightError.message : "";
        if (msg.includes("per-minute request quota")) {
          failedProviderIds.add(currentProviderId);
          const nextCandidate = this.router.fallbackEngine.canFallback(
            decision,
            "RATE_LIMITED",
            attemptedKeys,
            failedProviderIds,
          );
          if (nextCandidate) {
            currentProviderId = nextCandidate.providerId;
            currentModelId = nextCandidate.modelId;
            fallbackUsed = true;
            continue;
          }
        }
        throw preFlightError;
      }

      const attemptStart = Date.now();
      let emittedStreamChunk = false;
      const wrappedOnChunk: ProviderStreamCallback | undefined = request.onChunk
        ? (chunk) => {
            if (chunk.type === "delta" || chunk.type === "tool_call") {
              emittedStreamChunk = true;
            }
            request.onChunk?.(chunk);
          }
        : undefined;

      try {
        const turnRequest = {
          model: currentModelId,
          systemInstruction: request.systemInstruction,
          steps,
          tools: request.tools ?? [],
          signal: request.signal,
        };

        const response = wrappedOnChunk
          ? await this.gateway.streamInteraction(turnRequest, wrappedOnChunk, currentProviderId, {
              requestId,
              timeoutMs: request.timeoutMs,
            })
          : await this.gateway.generateInteraction(turnRequest, currentProviderId, {
              requestId,
              timeoutMs: request.timeoutMs,
            });

        const attemptDuration = Date.now() - attemptStart;
        const totalDuration = Date.now() - totalStart;
        this.catalog.health.recordSuccess(currentProviderId, currentModelId, attemptDuration);

        const accounting = this.accounting.recordExecution({
          requestId,
          correlationId,
          projectId: request.projectId,
          workOrderId: request.workOrderId,
          workId: request.workId,
          taskId: request.taskId,
          agentId: request.agentId,
          providerId: currentProviderId,
          modelId: currentModelId,
          modelEntry,
          isPaidOrCloud,
          routingMode,
          profile: request.profile,
          status: fallbackUsed ? "FALLBACK_SUCCEEDED" : "COMPLETED",
          estimatedInputTokens,
          usage: response.usage,
          durationMs: totalDuration,
          retries: Math.max(0, attempts - 1),
          fallbackUsed,
        });

        this.recordAudit({
          requestId,
          correlationId,
          actor: request.actorId ?? request.agentId ?? "ai-execution-engine",
          projectId: request.projectId,
          workOrderId: request.workOrderId,
          providerId: currentProviderId,
          modelId: currentModelId,
          routingMode,
          status: accounting.status,
          durationMs: totalDuration,
          totalTokens: accounting.totalTokens,
          costStatus: accounting.costStatus,
          fallbackUsed,
        });

        return {
          requestId,
          correlationId,
          providerId: currentProviderId,
          modelId: currentModelId,
          routingDecision: decision,
          response,
          accounting,
          fallbackUsed,
          attempts,
          durationMs: totalDuration,
        };
      } catch (error) {
        const attemptDuration = Date.now() - attemptStart;
        const norm = normalizeProviderError(error, currentProviderId, currentModelId);
        const isCancelled = norm.code === "CANCELLED" || request.signal?.aborted === true;

        this.catalog.health.recordFailure(
          currentProviderId,
          currentModelId,
          norm.code,
          norm.retryAfterMs,
        );

        this.accounting.recordExecution({
          requestId,
          correlationId,
          projectId: request.projectId,
          workOrderId: request.workOrderId,
          workId: request.workId,
          taskId: request.taskId,
          agentId: request.agentId,
          providerId: currentProviderId,
          modelId: currentModelId,
          modelEntry,
          isPaidOrCloud,
          routingMode,
          profile: request.profile,
          status: isCancelled ? "CANCELLED" : "FAILED",
          estimatedInputTokens,
          usage: null,
          durationMs: attemptDuration,
          retries: Math.max(0, attempts - 1),
          fallbackUsed,
          errorCode: norm.code,
        });

        this.recordAudit({
          requestId,
          correlationId,
          actor: request.actorId ?? request.agentId ?? "ai-execution-engine",
          projectId: request.projectId,
          workOrderId: request.workOrderId,
          providerId: currentProviderId,
          modelId: currentModelId,
          routingMode,
          status: isCancelled ? "CANCELLED" : "FAILED",
          durationMs: attemptDuration,
          totalTokens: null,
          costStatus: isPaidOrCloud ? "UNKNOWN" : "FREE_LOCAL",
          fallbackUsed,
          errorMessage: norm.message,
        });

        if (
          norm.code === "RATE_LIMITED" ||
          norm.code === "PROVIDER_UNAVAILABLE" ||
          norm.code === "NETWORK"
        ) {
          failedProviderIds.add(currentProviderId);
        }

        // Never silently splice a second model onto a stream that already emitted partial chunks
        if (!isCancelled && !emittedStreamChunk) {
          const nextCandidate = this.router.fallbackEngine.canFallback(
            decision,
            norm.code,
            attemptedKeys,
            failedProviderIds,
          );
          if (nextCandidate) {
            currentProviderId = nextCandidate.providerId;
            currentModelId = nextCandidate.modelId;
            fallbackUsed = true;
            continue;
          }
        }

        throw error;
      } finally {
        releaseSlot?.();
      }
    }
  }

  public async stream(
    request: Omit<AiExecutionRequest, "onChunk">,
    onChunk: ProviderStreamCallback,
  ): Promise<AiExecutionResult> {
    return this.execute({ ...request, onChunk, requireStreaming: true });
  }

  private recordAudit(params: {
    requestId: string;
    correlationId: string;
    actor: string;
    projectId?: string;
    workOrderId?: string;
    providerId: string;
    modelId: string;
    routingMode: RoutingMode;
    status: string;
    durationMs: number;
    totalTokens: number | null;
    costStatus: string;
    fallbackUsed: boolean;
    errorMessage?: string;
  }): void {
    if (!this.auditService) return;
    const failed = params.status === "FAILED" || params.status === "CANCELLED";
    this.auditService.record({
      taskId: `ai-${params.requestId.slice(0, 12)}`,
      actor: params.actor,
      operation: `ai.execute:${params.providerId}/${params.modelId}`,
      category: "system",
      workingDirectory: ".",
      policyLevel: "AUTO",
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      status: params.status === "CANCELLED" ? "CANCELLED" : failed ? "FAILED" : "COMPLETED",
      exitCode: failed ? 1 : 0,
      durationMs: params.durationMs,
      errorSummary: params.errorMessage ? redactText(params.errorMessage).slice(0, 300) : null,
      input: {
        requestId: params.requestId,
        correlationId: params.correlationId,
        projectId: params.projectId ?? null,
        workOrderId: params.workOrderId ?? null,
        providerId: params.providerId,
        modelId: params.modelId,
        routingMode: params.routingMode,
        status: params.status,
        totalTokens: params.totalTokens,
        costStatus: params.costStatus,
        fallbackUsed: params.fallbackUsed,
      },
    });
  }
}
