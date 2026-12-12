import crypto from "node:crypto";
import { PolicyDeniedError, ResourceLimitError } from "../../kernel/errors.js";
import type {
  AiExecutionAccountingRecord,
  AiExecutionStatus,
  CostClassification,
  ExecutionBudgetConfig,
  ModelCatalogEntry,
  ModelTaskProfile,
  NormalizedProviderErrorCode,
  ProjectAiUsageSummary,
  RoutingMode,
  SynapseEventBus,
} from "../../kernel/index.js";
import type { AiAccountingFilter, SqliteStage7Repository } from "../../storage/index.js";
import type { TokenUsage } from "../agent-gateway/index.js";
import type { ResourceManager } from "../autonomy/index.js";
import { estimateCostForModel } from "./model-selector.js";

export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateTokensFromCharCount(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / 4));
}

export interface AiResourceAccountingOptions {
  resourceManager: ResourceManager;
  repository?: SqliteStage7Repository;
  eventBus?: SynapseEventBus;
  defaultMaxConcurrentAiCalls?: number;
  defaultMaxRpmPerProvider?: number;
}

export interface PreFlightBudgetCheckInput {
  providerId: string;
  model: ModelCatalogEntry | null;
  isPaidOrCloud: boolean;
  estimatedInputTokens: number;
  expectedOutputTokens?: number;
  budget?: ExecutionBudgetConfig;
}

export interface RecordAiExecutionInput {
  requestId: string;
  correlationId?: string | null;
  projectId?: string | null;
  workOrderId?: string | null;
  workId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  providerId: string;
  modelId: string;
  modelEntry: ModelCatalogEntry | null;
  isPaidOrCloud: boolean;
  routingMode: RoutingMode;
  profile: ModelTaskProfile;
  status: AiExecutionStatus;
  estimatedInputTokens: number;
  usage: TokenUsage | null;
  durationMs: number;
  retries: number;
  fallbackUsed: boolean;
  errorCode?: NormalizedProviderErrorCode | null;
}

/**
 * Integrates Stage 7 AI execution with ResourceManager and persistent SQLite
 * `ai_execution_accounting`: enforces paid-provider policy, concurrency limits,
 * per-provider RPM quotas, daily token caps, and per-execution token/USD budgets,
 * while tracking real tokens and honestly distinguishing FREE_LOCAL / KNOWN / UNKNOWN costs.
 */
export class AiResourceAccountingService {
  private readonly resourceManager: ResourceManager;
  private readonly repository?: SqliteStage7Repository;
  private readonly eventBus?: SynapseEventBus;
  private readonly defaultMaxConcurrentAiCalls: number;
  private readonly defaultMaxRpmPerProvider: number;

  private activeAiCalls = 0;
  private reservedInFlightTokens = 0;
  private readonly providerRequestTimestamps = new Map<string, number[]>();
  private readonly inMemoryHistory: AiExecutionAccountingRecord[] = [];

  constructor(options: AiResourceAccountingOptions) {
    this.resourceManager = options.resourceManager;
    this.repository = options.repository;
    this.eventBus = options.eventBus;
    this.defaultMaxConcurrentAiCalls = options.defaultMaxConcurrentAiCalls ?? 4;
    this.defaultMaxRpmPerProvider = options.defaultMaxRpmPerProvider ?? 60;
  }

  public getActiveConcurrentCalls(): number {
    return this.activeAiCalls;
  }

  public getProviderRequestsLastMinute(providerId: string, nowMs = Date.now()): number {
    const cutoff = nowMs - 60_000;
    const list = (this.providerRequestTimestamps.get(providerId) ?? []).filter((t) => t > cutoff);
    this.providerRequestTimestamps.set(providerId, list);
    return list.length;
  }

  public assertExecutionAllowed(input: PreFlightBudgetCheckInput): {
    estimatedCostUsd: number | null;
    costStatus: CostClassification;
  } {
    // 1. Central paid-provider & provider-allowlist enforcement via ResourceManager
    try {
      this.resourceManager.assertProviderAllowed({
        providerId: input.providerId,
        isPaidOrCloud: input.isPaidOrCloud,
      });
    } catch (error) {
      if (input.isPaidOrCloud && !this.resourceManager.getLimits().allowPaidProviders) {
        throw new PolicyDeniedError(
          error instanceof Error ? error.message : "Paid provider blocked by policy",
          { details: { providerId: input.providerId, allowPaidProviders: false } },
        );
      }
      throw error;
    }

    // 2. Daily token limit / auto-pause check (including atomic in-flight token reservations)
    const snapshot = this.resourceManager.getSnapshot();
    if (snapshot.autoPaused) {
      throw new ResourceLimitError(
        snapshot.pauseReason ?? "Resource limits exceeded; AI execution paused",
        { details: { providerId: input.providerId, tokensToday: snapshot.tokensUsedToday } },
      );
    }

    const expectedOut = Math.max(0, input.expectedOutputTokens ?? 500);
    const estimatedTotal = Math.max(0, input.estimatedInputTokens) + expectedOut;

    if (
      snapshot.limits.autoPauseOnLimit &&
      snapshot.tokensUsedToday + this.reservedInFlightTokens + estimatedTotal >
        snapshot.limits.maxDailyTokens
    ) {
      throw new ResourceLimitError(
        `Estimated request tokens (${estimatedTotal}) plus in-flight reservations (${this.reservedInFlightTokens}) would exceed daily token limit (${snapshot.tokensUsedToday}/${snapshot.limits.maxDailyTokens})`,
        {
          details: {
            providerId: input.providerId,
            todayTokensUsed: snapshot.tokensUsedToday,
            reservedInFlightTokens: this.reservedInFlightTokens,
            estimatedTotal,
            maxDailyTokens: snapshot.limits.maxDailyTokens,
          },
        },
      );
    }

    // 3. Per-execution token budget
    if (
      input.budget?.maxTokensPerExecution !== undefined &&
      estimatedTotal > input.budget.maxTokensPerExecution
    ) {
      throw new ResourceLimitError(
        `Estimated execution tokens (${estimatedTotal}) exceed per-execution budget (${input.budget.maxTokensPerExecution})`,
        {
          details: {
            estimatedTotal,
            maxTokensPerExecution: input.budget.maxTokensPerExecution,
          },
        },
      );
    }

    // 4. Verified cost estimate & fail-closed USD budget enforcement
    const costEst = input.model
      ? estimateCostForModel(
          input.model,
          input.estimatedInputTokens,
          expectedOut,
          !input.isPaidOrCloud,
        )
      : {
          estimatedCostUsd: input.isPaidOrCloud ? null : 0,
          costStatus: (input.isPaidOrCloud ? "UNKNOWN" : "FREE_LOCAL") as CostClassification,
        };

    if (input.budget?.maxCostUsdPerExecution !== undefined) {
      if (
        costEst.estimatedCostUsd !== null &&
        costEst.estimatedCostUsd > input.budget.maxCostUsdPerExecution
      ) {
        throw new ResourceLimitError(
          `Estimated execution cost ($${costEst.estimatedCostUsd}) exceeds per-execution budget ($${input.budget.maxCostUsdPerExecution})`,
          {
            details: {
              estimatedCostUsd: costEst.estimatedCostUsd,
              maxCostUsdPerExecution: input.budget.maxCostUsdPerExecution,
            },
          },
        );
      }
      if (
        input.isPaidOrCloud &&
        (costEst.estimatedCostUsd === null || costEst.costStatus === "UNKNOWN")
      ) {
        throw new ResourceLimitError(
          `Cannot enforce per-execution USD budget ($${input.budget.maxCostUsdPerExecution}) on paid/cloud provider '${input.providerId}' because model pricing is UNKNOWN`,
          {
            details: {
              providerId: input.providerId,
              costStatus: costEst.costStatus,
              maxCostUsdPerExecution: input.budget.maxCostUsdPerExecution,
            },
          },
        );
      }
    }

    // 5. Provider RPM quota check
    const maxRpm = input.budget?.maxProviderRequestsPerMinute ?? this.defaultMaxRpmPerProvider;
    const recentRpm = this.getProviderRequestsLastMinute(input.providerId);
    if (recentRpm >= maxRpm) {
      throw new ResourceLimitError(
        `Provider '${input.providerId}' reached per-minute request quota (${recentRpm}/${maxRpm} RPM)`,
        { details: { providerId: input.providerId, recentRpm, maxRpm } },
      );
    }

    return costEst;
  }

  public acquireExecutionSlot(
    providerId: string,
    budget?: ExecutionBudgetConfig,
    reservedTokens = 0,
  ): () => void {
    const maxConcurrent = Math.min(
      budget?.maxConcurrentAiCalls ?? this.defaultMaxConcurrentAiCalls,
      Math.max(1, this.resourceManager.getLimits().maxConcurrentJobs * 2),
    );
    if (this.activeAiCalls >= maxConcurrent) {
      throw new ResourceLimitError(`Maximum concurrent AI calls (${maxConcurrent}) reached`, {
        details: { activeAiCalls: this.activeAiCalls, maxConcurrent },
      });
    }

    const safeReserved = Math.max(0, Math.round(reservedTokens));
    this.activeAiCalls += 1;
    this.reservedInFlightTokens += safeReserved;
    const now = Date.now();
    const list = this.providerRequestTimestamps.get(providerId) ?? [];
    list.push(now);
    this.providerRequestTimestamps.set(providerId, list);

    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.activeAiCalls = Math.max(0, this.activeAiCalls - 1);
        this.reservedInFlightTokens = Math.max(0, this.reservedInFlightTokens - safeReserved);
      }
    };
  }

  public recordExecution(input: RecordAiExecutionInput): AiExecutionAccountingRecord {
    const hasReportedTokens =
      input.usage !== null &&
      (input.usage.totalTokens > 0 || input.usage.inputTokens > 0 || input.usage.outputTokens > 0);

    const inputTokens = hasReportedTokens && input.usage ? input.usage.inputTokens : null;
    const outputTokens = hasReportedTokens && input.usage ? input.usage.outputTokens : null;
    const thoughtTokens = hasReportedTokens && input.usage ? input.usage.thoughtTokens : null;
    const totalTokens = hasReportedTokens && input.usage ? input.usage.totalTokens : null;

    const est = input.modelEntry
      ? estimateCostForModel(input.modelEntry, input.estimatedInputTokens, 0, !input.isPaidOrCloud)
      : {
          estimatedCostUsd: input.isPaidOrCloud ? null : 0,
          costStatus: (input.isPaidOrCloud ? "UNKNOWN" : "FREE_LOCAL") as CostClassification,
        };

    let actualCostUsd: number | null = null;
    let costStatus: CostClassification = est.costStatus;

    if (!input.isPaidOrCloud) {
      actualCostUsd = 0;
      costStatus = "FREE_LOCAL";
    } else if (
      input.modelEntry?.pricing.verified &&
      inputTokens !== null &&
      outputTokens !== null
    ) {
      const actual = estimateCostForModel(input.modelEntry, inputTokens, outputTokens, false);
      actualCostUsd = actual.estimatedCostUsd;
      costStatus = actual.costStatus;
    } else {
      actualCostUsd = null;
      costStatus = "UNKNOWN";
    }

    const record: AiExecutionAccountingRecord = {
      id: crypto.randomUUID(),
      requestId: input.requestId,
      correlationId: input.correlationId ?? null,
      projectId: input.projectId ?? null,
      workOrderId: input.workOrderId ?? null,
      workId: input.workId ?? null,
      taskId: input.taskId ?? null,
      agentId: input.agentId ?? null,
      providerId: input.providerId,
      modelId: input.modelId,
      routingMode: input.routingMode,
      profile: input.profile,
      status: input.status,
      estimatedInputTokens: Math.max(0, Math.round(input.estimatedInputTokens)),
      inputTokens,
      outputTokens,
      thoughtTokens,
      totalTokens,
      estimatedCostUsd: est.estimatedCostUsd,
      actualCostUsd,
      costStatus,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      retries: Math.max(0, Math.round(input.retries)),
      fallbackUsed: input.fallbackUsed,
      errorCode: input.errorCode ?? null,
      recordedAt: new Date().toISOString(),
    };

    if (this.repository) {
      this.repository.recordAccounting(record);
    } else {
      this.inMemoryHistory.push(record);
    }

    // Feed real usage back into central ResourceManager (preserving UNKNOWN semantics when null)
    this.resourceManager.recordUsage({
      workId: input.workId ?? null,
      providerId: input.providerId,
      category: "WORK",
      durationMs: record.durationMs,
      tokensUsed: totalTokens,
      estimatedCostUsd: actualCostUsd,
    });

    this.eventBus?.emit("ai:executed", record);
    return record;
  }

  public listAccounting(filter: AiAccountingFilter = {}): AiExecutionAccountingRecord[] {
    if (this.repository) {
      return this.repository.listAccounting(filter);
    }
    const filtered = this.inMemoryHistory.filter((r) => {
      if (filter.projectId && r.projectId !== filter.projectId) return false;
      if (filter.workOrderId && r.workOrderId !== filter.workOrderId) return false;
      if (filter.workId && r.workId !== filter.workId) return false;
      if (filter.providerId && r.providerId !== filter.providerId) return false;
      if (filter.agentId && r.agentId !== filter.agentId) return false;
      if (filter.sinceIso && r.recordedAt < filter.sinceIso) return false;
      return true;
    });
    const limit =
      filter.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(500, Math.trunc(filter.limit)))
        : 200;
    return filtered.slice(-limit).reverse();
  }

  public summarizeUsage(filter?: {
    projectId?: string;
    workOrderId?: string;
    sinceIso?: string;
  }): ProjectAiUsageSummary {
    if (this.repository) {
      return this.repository.summarizeUsage(filter);
    }
    const items = this.inMemoryHistory.filter((r) => {
      if (filter?.projectId && r.projectId !== filter.projectId) return false;
      if (filter?.workOrderId && r.workOrderId !== filter.workOrderId) return false;
      if (filter?.sinceIso && r.recordedAt < filter.sinceIso) return false;
      return true;
    });
    const byProvider: ProjectAiUsageSummary["byProvider"] = {};
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalTokens = 0;
    let knownCostUsd = 0;
    let unknownCostRequests = 0;
    let unknownTokenRequests = 0;
    let completedRequests = 0;
    let failedRequests = 0;
    let cancelledRequests = 0;

    for (const r of items) {
      if (r.status === "COMPLETED" || r.status === "FALLBACK_SUCCEEDED") completedRequests += 1;
      else if (r.status === "CANCELLED") cancelledRequests += 1;
      else failedRequests += 1;

      if (r.totalTokens === null) unknownTokenRequests += 1;
      else {
        totalTokens += r.totalTokens;
        totalInputTokens += r.inputTokens ?? 0;
        totalOutputTokens += r.outputTokens ?? 0;
      }

      if (r.costStatus === "UNKNOWN" || r.actualCostUsd === null) unknownCostRequests += 1;
      else knownCostUsd += r.actualCostUsd;

      const bucket = byProvider[r.providerId] ?? {
        requests: 0,
        failedRequests: 0,
        tokens: 0,
        knownCostUsd: 0,
        unknownCostRequests: 0,
      };
      bucket.requests += 1;
      if (r.status === "FAILED") bucket.failedRequests += 1;
      if (r.totalTokens !== null) bucket.tokens += r.totalTokens;
      if (r.costStatus === "UNKNOWN" || r.actualCostUsd === null) bucket.unknownCostRequests += 1;
      else bucket.knownCostUsd += r.actualCostUsd;
      byProvider[r.providerId] = bucket;
    }

    return {
      projectId: filter?.projectId ?? null,
      totalRequests: items.length,
      completedRequests,
      failedRequests,
      cancelledRequests,
      totalInputTokens,
      totalOutputTokens,
      totalTokens,
      knownCostUsd: Math.round(knownCostUsd * 1_000_000) / 1_000_000,
      unknownCostRequests,
      unknownTokenRequests,
      byProvider,
    };
  }
}
