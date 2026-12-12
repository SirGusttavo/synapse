import crypto from "node:crypto";
import type {
  BenchmarkCategory,
  CostClassification,
  EvidenceConfidenceLevel,
  ModelCategoryMetrics,
  ModelEvaluationRecord,
  ModelIntelligenceInsight,
  ModelPerformanceProfile,
  ModelRoutingRecommendation,
} from "../../kernel/index.js";
import type {
  IStage73Repository,
  ModelEvaluationFilter,
  ModelInsightFilter,
} from "../../storage/index.js";
import { redactText } from "../security/redactor.js";

export interface ModelIntelligenceServiceOptions {
  repository?: IStage73Repository;
  /** Minimum evaluations in a category before adaptive routing may consider the model. Default: 3. */
  minSamplesForAdaptiveRouting?: number;
}

export interface AdaptiveRoutingSignal {
  providerId: string;
  modelId: string;
  category: BenchmarkCategory;
  benchmarkVersion: string;
  averageScore: number;
  successRate: number;
  averageLatencyMs: number;
  sampleCount: number;
  confidence: EvidenceConfidenceLevel;
  /** Bounded quality bonus in [-10, +15] applied strictly AFTER all security/privacy/budget gates. */
  routingBonus: number;
  evidence: string;
}

function classifyConfidence(sampleCount: number): EvidenceConfidenceLevel {
  if (sampleCount >= 8) return "HIGH";
  if (sampleCount >= 3) return "MEDIUM";
  return "LOW";
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function computeConsistency(records: readonly ModelEvaluationRecord[]): number {
  if (records.length <= 1) return 1;
  const byScenario = new Map<string, boolean[]>();
  for (const r of records) {
    const arr = byScenario.get(r.scenarioId) ?? [];
    arr.push(r.passed);
    byScenario.set(r.scenarioId, arr);
  }
  const scores: number[] = [];
  for (const outcomes of byScenario.values()) {
    if (outcomes.length <= 1) {
      scores.push(1);
    } else {
      const trues = outcomes.filter(Boolean).length;
      scores.push(Math.max(trues, outcomes.length - trues) / outcomes.length);
    }
  }
  if (scores.length === 0) return 1;
  return round4(scores.reduce((a, b) => a + b, 0) / scores.length);
}

function aggregateCost(records: readonly ModelEvaluationRecord[]): {
  avgCostUsd: number | null;
  costStatus: CostClassification;
} {
  if (records.length === 0) {
    return { avgCostUsd: null, costStatus: "UNKNOWN" };
  }
  const allFreeLocal = records.every((r) => r.costStatus === "FREE_LOCAL");
  if (allFreeLocal) {
    return { avgCostUsd: 0, costStatus: "FREE_LOCAL" };
  }
  const anyUnknown = records.some((r) => r.costStatus === "UNKNOWN" || r.actualCostUsd === null);
  if (anyUnknown) {
    // Never coerce UNKNOWN cost to 0
    return { avgCostUsd: null, costStatus: "UNKNOWN" };
  }
  const sum = records.reduce((acc, r) => acc + (r.actualCostUsd ?? 0), 0);
  return {
    avgCostUsd: Math.round((sum / records.length) * 1_000_000) / 1_000_000,
    costStatus: "KNOWN",
  };
}

export class ModelIntelligenceService {
  private readonly repository?: IStage73Repository;
  private readonly minSamplesForAdaptiveRouting: number;
  private readonly inMemoryEvaluations: ModelEvaluationRecord[] = [];
  private readonly inMemoryInsights: ModelIntelligenceInsight[] = [];

  constructor(options: ModelIntelligenceServiceOptions = {}) {
    this.repository = options.repository;
    this.minSamplesForAdaptiveRouting = Math.max(2, options.minSamplesForAdaptiveRouting ?? 3);
  }

  public recordEvaluation(record: ModelEvaluationRecord): ModelEvaluationRecord {
    const sanitized = this.sanitizeEvaluation(record);
    if (this.repository) {
      this.repository.recordEvaluation(sanitized);
    } else {
      this.inMemoryEvaluations.push(sanitized);
    }
    return sanitized;
  }

  public recordEvaluationsBatch(
    records: readonly ModelEvaluationRecord[],
  ): ModelEvaluationRecord[] {
    const sanitized = records.map((r) => this.sanitizeEvaluation(r));
    if (this.repository) {
      this.repository.recordEvaluationsBatch(sanitized);
    } else {
      this.inMemoryEvaluations.push(...sanitized);
    }
    return sanitized;
  }

  public listEvaluations(filter: ModelEvaluationFilter = {}): ModelEvaluationRecord[] {
    if (this.repository) {
      return this.repository.listEvaluations(filter);
    }
    const filtered = this.inMemoryEvaluations.filter((r) => {
      if (filter.providerId && r.providerId !== filter.providerId) return false;
      if (filter.modelId && r.modelId !== filter.modelId) return false;
      if (filter.modelVersion && r.modelVersion !== filter.modelVersion) return false;
      if (filter.benchmarkVersion && r.benchmarkVersion !== filter.benchmarkVersion) return false;
      if (filter.category && r.category !== filter.category) return false;
      if (filter.scenarioId && r.scenarioId !== filter.scenarioId) return false;
      if (filter.runId && r.runId !== filter.runId) return false;
      if (filter.sinceIso && r.executedAt < filter.sinceIso) return false;
      return true;
    });
    const limit = filter.limit ?? 1_000;
    return [...filtered].reverse().slice(0, limit);
  }

  public listInsights(filter: ModelInsightFilter = {}): ModelIntelligenceInsight[] {
    if (this.repository) {
      return this.repository.listInsights(filter);
    }
    return this.inMemoryInsights
      .filter((i) => {
        if (filter.providerId && i.providerId !== filter.providerId) return false;
        if (filter.modelId && i.modelId !== filter.modelId) return false;
        if (filter.kind && i.kind !== filter.kind) return false;
        if (filter.category && i.category !== filter.category) return false;
        return true;
      })
      .slice(0, filter.limit ?? 100);
  }

  public listPerformanceProfiles(filter?: {
    providerId?: string;
    modelId?: string;
    benchmarkVersion?: string;
  }): ModelPerformanceProfile[] {
    const records = this.listEvaluations({
      providerId: filter?.providerId,
      modelId: filter?.modelId,
      benchmarkVersion: filter?.benchmarkVersion,
      limit: 5_000,
    });
    if (records.length === 0) return [];

    // Group strictly by (providerId, modelId, benchmarkVersion) to preserve benchmark parity
    const groups = new Map<string, ModelEvaluationRecord[]>();
    for (const r of records) {
      const key = `${r.providerId}::${r.modelId}::${r.benchmarkVersion}`;
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    const profiles: ModelPerformanceProfile[] = [];
    for (const groupRecords of groups.values()) {
      profiles.push(this.computeProfileFromRecords(groupRecords));
    }

    return profiles.sort((a, b) => {
      if (b.overallAverageScore !== a.overallAverageScore) {
        return b.overallAverageScore - a.overallAverageScore;
      }
      return a.overallAverageLatencyMs - b.overallAverageLatencyMs;
    });
  }

  public getPerformanceProfile(
    providerId: string,
    modelId: string,
    benchmarkVersion?: string,
  ): ModelPerformanceProfile | null {
    const profiles = this.listPerformanceProfiles({ providerId, modelId, benchmarkVersion });
    if (profiles.length === 0) return null;
    // Prefer latest evaluated benchmark version if none specified
    return (
      [...profiles].sort((a, b) => b.lastEvaluatedAt.localeCompare(a.lastEvaluatedAt))[0] ?? null
    );
  }

  public analyzeInsights(filter?: {
    providerId?: string;
    modelId?: string;
    benchmarkVersion?: string;
    persist?: boolean;
  }): ModelIntelligenceInsight[] {
    const records = this.listEvaluations({
      providerId: filter?.providerId,
      modelId: filter?.modelId,
      benchmarkVersion: filter?.benchmarkVersion,
      limit: 5_000,
    });
    if (records.length === 0) return [];

    // Chronological ascending for trend comparison
    const ascending = [...records].sort((a, b) => a.executedAt.localeCompare(b.executedAt));
    const groups = new Map<string, ModelEvaluationRecord[]>();
    for (const r of ascending) {
      const key = `${r.providerId}::${r.modelId}::${r.category}::${r.benchmarkVersion}`;
      const arr = groups.get(key) ?? [];
      arr.push(r);
      groups.set(key, arr);
    }

    const insights: ModelIntelligenceInsight[] = [];
    const detectedAt = new Date().toISOString();

    for (const group of groups.values()) {
      const first = group[0];
      if (!first) continue;
      const sampleSize = group.length;
      const confidence = classifyConfidence(sampleSize);

      // 1. Instability check (>= 3 samples)
      if (sampleSize >= 3) {
        const failRate = group.filter((r) => !r.passed).length / sampleSize;
        const consistency = computeConsistency(group);
        if (failRate >= 0.25 || consistency < 0.7) {
          insights.push({
            id: crypto.randomUUID(),
            kind: "INSTABILITY",
            severity: failRate >= 0.5 ? "HIGH" : "WARN",
            providerId: first.providerId,
            modelId: first.modelId,
            category: first.category,
            benchmarkVersion: first.benchmarkVersion,
            summary: `Instability detected for ${first.providerId}/${first.modelId} in ${first.category}: failureRate=${Math.round(failRate * 100)}%, consistency=${consistency}`,
            baselineValue: 1,
            currentValue: round4(1 - failRate),
            deltaPercent: round4(-failRate * 100),
            sampleSize,
            confidence,
            evidence: `samples=${sampleSize}, failed=${group.filter((r) => !r.passed).length}, consistency=${consistency}`,
            detectedAt,
          });
        }
      }

      // 2. Chronological split comparisons (>= 4 samples for baseline vs recent)
      if (sampleSize >= 4) {
        const mid = Math.floor(sampleSize / 2);
        const baseline = group.slice(0, mid);
        const recent = group.slice(mid);

        const baseScore = baseline.reduce((s, r) => s + r.score, 0) / baseline.length;
        const recentScore = recent.reduce((s, r) => s + r.score, 0) / recent.length;
        const scoreDelta = recentScore - baseScore;

        if (scoreDelta >= 0.1) {
          insights.push({
            id: crypto.randomUUID(),
            kind: "PERFORMANCE_IMPROVEMENT",
            severity: "INFO",
            providerId: first.providerId,
            modelId: first.modelId,
            category: first.category,
            benchmarkVersion: first.benchmarkVersion,
            summary: `Quality improved for ${first.providerId}/${first.modelId} in ${first.category} (${round4(baseScore)} -> ${round4(recentScore)})`,
            baselineValue: round4(baseScore),
            currentValue: round4(recentScore),
            deltaPercent:
              baseScore > 0 ? round4((scoreDelta / baseScore) * 100) : round4(scoreDelta * 100),
            sampleSize,
            confidence,
            evidence: `baseline_n=${baseline.length}, recent_n=${recent.length}, benchmark=${first.benchmarkVersion}`,
            detectedAt,
          });
        } else if (scoreDelta <= -0.1) {
          insights.push({
            id: crypto.randomUUID(),
            kind: "QUALITY_DEGRADATION",
            severity: scoreDelta <= -0.25 ? "HIGH" : "WARN",
            providerId: first.providerId,
            modelId: first.modelId,
            category: first.category,
            benchmarkVersion: first.benchmarkVersion,
            summary: `Quality degradation detected for ${first.providerId}/${first.modelId} in ${first.category} (${round4(baseScore)} -> ${round4(recentScore)})`,
            baselineValue: round4(baseScore),
            currentValue: round4(recentScore),
            deltaPercent:
              baseScore > 0 ? round4((scoreDelta / baseScore) * 100) : round4(scoreDelta * 100),
            sampleSize,
            confidence,
            evidence: `baseline_n=${baseline.length}, recent_n=${recent.length}, benchmark=${first.benchmarkVersion}`,
            detectedAt,
          });
        }

        // Latency increase (>= +35% and >= 50ms increase)
        const baseLat = baseline.reduce((s, r) => s + r.latencyMs, 0) / baseline.length;
        const recentLat = recent.reduce((s, r) => s + r.latencyMs, 0) / recent.length;
        if (baseLat > 0 && recentLat - baseLat >= 50 && (recentLat - baseLat) / baseLat >= 0.35) {
          const pct = ((recentLat - baseLat) / baseLat) * 100;
          insights.push({
            id: crypto.randomUUID(),
            kind: "LATENCY_INCREASE",
            severity: pct >= 75 ? "HIGH" : "WARN",
            providerId: first.providerId,
            modelId: first.modelId,
            category: first.category,
            benchmarkVersion: first.benchmarkVersion,
            summary: `Latency increased by ${Math.round(pct)}% for ${first.providerId}/${first.modelId} in ${first.category}`,
            baselineValue: round4(baseLat),
            currentValue: round4(recentLat),
            deltaPercent: round4(pct),
            sampleSize,
            confidence,
            evidence: `baseline_ms=${Math.round(baseLat)}, recent_ms=${Math.round(recentLat)}`,
            detectedAt,
          });
        }

        // Known cost increase (>= +25%)
        const baseCosts = baseline
          .filter((r) => r.costStatus === "KNOWN" && r.actualCostUsd !== null)
          .map((r) => r.actualCostUsd as number);
        const recentCosts = recent
          .filter((r) => r.costStatus === "KNOWN" && r.actualCostUsd !== null)
          .map((r) => r.actualCostUsd as number);
        if (baseCosts.length >= 2 && recentCosts.length >= 2) {
          const bAvg = baseCosts.reduce((a, b) => a + b, 0) / baseCosts.length;
          const rAvg = recentCosts.reduce((a, b) => a + b, 0) / recentCosts.length;
          if (bAvg > 0 && (rAvg - bAvg) / bAvg >= 0.25) {
            const pct = ((rAvg - bAvg) / bAvg) * 100;
            insights.push({
              id: crypto.randomUUID(),
              kind: "COST_INCREASE",
              severity: pct >= 50 ? "HIGH" : "WARN",
              providerId: first.providerId,
              modelId: first.modelId,
              category: first.category,
              benchmarkVersion: first.benchmarkVersion,
              summary: `Known cost increased by ${Math.round(pct)}% for ${first.providerId}/${first.modelId} in ${first.category}`,
              baselineValue: round4(bAvg),
              currentValue: round4(rAvg),
              deltaPercent: round4(pct),
              sampleSize: baseCosts.length + recentCosts.length,
              confidence: classifyConfidence(baseCosts.length + recentCosts.length),
              evidence: `baseline_usd=${bAvg.toFixed(6)}, recent_usd=${rAvg.toFixed(6)}`,
              detectedAt,
            });
          }
        }

        // Capability change (tool-calling success drop)
        const baseTools = baseline.filter(
          (r) => r.toolCallExpected && r.toolCallSucceeded !== null,
        );
        const recentTools = recent.filter(
          (r) => r.toolCallExpected && r.toolCallSucceeded !== null,
        );
        if (baseTools.length >= 2 && recentTools.length >= 2) {
          const bRate = baseTools.filter((r) => r.toolCallSucceeded).length / baseTools.length;
          const rRate = recentTools.filter((r) => r.toolCallSucceeded).length / recentTools.length;
          if (bRate >= 0.8 && rRate <= 0.4) {
            insights.push({
              id: crypto.randomUUID(),
              kind: "CAPABILITY_CHANGE",
              severity: "HIGH",
              providerId: first.providerId,
              modelId: first.modelId,
              category: first.category,
              benchmarkVersion: first.benchmarkVersion,
              summary: `Tool-calling success dropped from ${Math.round(bRate * 100)}% to ${Math.round(rRate * 100)}% for ${first.providerId}/${first.modelId}`,
              baselineValue: round4(bRate),
              currentValue: round4(rRate),
              deltaPercent: round4(((rRate - bRate) / bRate) * 100),
              sampleSize: baseTools.length + recentTools.length,
              confidence: classifyConfidence(baseTools.length + recentTools.length),
              evidence: `baseline_tool_n=${baseTools.length}, recent_tool_n=${recentTools.length}`,
              detectedAt,
            });
          }
        }
      }

      // 3. Version regression across modelVersion within same (providerId, modelId, category, benchmarkVersion)
      const byVersion = new Map<string, ModelEvaluationRecord[]>();
      for (const r of group) {
        const list = byVersion.get(r.modelVersion) ?? [];
        list.push(r);
        byVersion.set(r.modelVersion, list);
      }
      if (byVersion.size >= 2) {
        const orderedVersions = [...byVersion.entries()].sort((a, b) => {
          const aTime = a[1][0]?.executedAt ?? "";
          const bTime = b[1][0]?.executedAt ?? "";
          return aTime.localeCompare(bTime);
        });
        const prevVer = orderedVersions[orderedVersions.length - 2];
        const currVer = orderedVersions[orderedVersions.length - 1];
        if (prevVer && currVer && prevVer[1].length >= 2 && currVer[1].length >= 2) {
          const prevAvg = prevVer[1].reduce((s, r) => s + r.score, 0) / prevVer[1].length;
          const currAvg = currVer[1].reduce((s, r) => s + r.score, 0) / currVer[1].length;
          if (prevAvg - currAvg >= 0.1) {
            insights.push({
              id: crypto.randomUUID(),
              kind: "VERSION_REGRESSION",
              severity: prevAvg - currAvg >= 0.25 ? "HIGH" : "WARN",
              providerId: first.providerId,
              modelId: first.modelId,
              category: first.category,
              benchmarkVersion: first.benchmarkVersion,
              summary: `Version regression detected for ${first.providerId}/${first.modelId} (${prevVer[0]} -> ${currVer[0]}) in ${first.category}`,
              baselineValue: round4(prevAvg),
              currentValue: round4(currAvg),
              deltaPercent: prevAvg > 0 ? round4(((currAvg - prevAvg) / prevAvg) * 100) : null,
              sampleSize: prevVer[1].length + currVer[1].length,
              confidence: classifyConfidence(prevVer[1].length + currVer[1].length),
              evidence: `prev_version=${prevVer[0]} (n=${prevVer[1].length}, score=${round4(prevAvg)}), curr_version=${currVer[0]} (n=${currVer[1].length}, score=${round4(currAvg)})`,
              detectedAt,
            });
          }
        }
      }
    }

    if (filter?.persist !== false && insights.length > 0) {
      if (this.repository) {
        this.repository.saveInsightsBatch(insights);
      } else {
        this.inMemoryInsights.unshift(...insights);
      }
    }

    return insights;
  }

  public recommendForCategory(
    category: BenchmarkCategory,
    opts?: {
      benchmarkVersion?: string;
      allowedProviderIds?: readonly string[];
      localOnly?: boolean;
      preferLowLatency?: boolean;
      preferLowCost?: boolean;
    },
  ): ModelRoutingRecommendation {
    const allEvaluations = this.listEvaluations({
      category,
      benchmarkVersion: opts?.benchmarkVersion,
      limit: 5_000,
    });
    if (allEvaluations.length === 0) {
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
        reason: `No evaluation history available for category '${category}'`,
        eligibleForAdaptiveRouting: false,
        alternatives: [],
      };
    }

    // Enforce benchmark version parity: if caller didn't pin one, pick the latest version present
    const targetVersion = opts?.benchmarkVersion ?? allEvaluations[0]?.benchmarkVersion ?? "v1";
    const versionMatched = allEvaluations.filter((r) => r.benchmarkVersion === targetVersion);

    const byModel = new Map<string, ModelEvaluationRecord[]>();
    for (const r of versionMatched) {
      if (opts?.allowedProviderIds && !opts.allowedProviderIds.includes(r.providerId)) {
        continue;
      }
      if (opts?.localOnly && r.costStatus !== "FREE_LOCAL") {
        continue;
      }
      const key = `${r.providerId}::${r.modelId}`;
      const list = byModel.get(key) ?? [];
      list.push(r);
      byModel.set(key, list);
    }

    const ranked = [...byModel.entries()]
      .map(([, list]) => {
        const sample = list[0] as ModelEvaluationRecord;
        const metrics = this.computeCategoryMetrics(category, list);
        // Composite rank strictly inside same benchmarkVersion
        let composite =
          metrics.averageScore * 100 + metrics.consistencyScore * 10 - metrics.failureRate * 25;
        if (opts?.preferLowLatency) {
          composite -= Math.min(20, metrics.averageLatencyMs / 200);
        }
        if (opts?.preferLowCost) {
          if (metrics.costStatus === "FREE_LOCAL") composite += 10;
          else if (metrics.averageCostPerTaskUsd !== null) {
            composite -= Math.min(15, metrics.averageCostPerTaskUsd * 1000);
          } else {
            composite -= 10;
          }
        }
        return {
          providerId: sample.providerId,
          modelId: sample.modelId,
          metrics,
          composite,
        };
      })
      .sort((a, b) => {
        if (b.composite !== a.composite) return b.composite - a.composite;
        return a.metrics.averageLatencyMs - b.metrics.averageLatencyMs;
      });

    const winner = ranked[0];
    if (!winner) {
      return {
        category,
        benchmarkVersion: targetVersion,
        recommendedProviderId: null,
        recommendedModelId: null,
        confidence: "LOW",
        sampleCount: 0,
        averageScore: null,
        averageLatencyMs: null,
        costStatus: "UNKNOWN",
        reason: `No eligible evaluated models matched filters for category '${category}' (${targetVersion})`,
        eligibleForAdaptiveRouting: false,
        alternatives: [],
      };
    }

    const eligibleForAdaptiveRouting =
      winner.metrics.sampleCount >= this.minSamplesForAdaptiveRouting &&
      winner.metrics.confidence !== "LOW";

    return {
      category,
      benchmarkVersion: targetVersion,
      recommendedProviderId: winner.providerId,
      recommendedModelId: winner.modelId,
      confidence: winner.metrics.confidence,
      sampleCount: winner.metrics.sampleCount,
      averageScore: winner.metrics.averageScore,
      averageLatencyMs: winner.metrics.averageLatencyMs,
      costStatus: winner.metrics.costStatus,
      reason: eligibleForAdaptiveRouting
        ? `Evidence-backed recommendation on benchmark '${targetVersion}': score=${winner.metrics.averageScore}, samples=${winner.metrics.sampleCount}, confidence=${winner.metrics.confidence}`
        : `Insufficient samples (${winner.metrics.sampleCount}/${this.minSamplesForAdaptiveRouting}) for adaptive routing; advisory only`,
      eligibleForAdaptiveRouting,
      alternatives: ranked.slice(1, 5).map((alt) => ({
        providerId: alt.providerId,
        modelId: alt.modelId,
        score: alt.metrics.averageScore,
        latencyMs: alt.metrics.averageLatencyMs,
        sampleCount: alt.metrics.sampleCount,
        confidence: alt.metrics.confidence,
      })),
    };
  }

  /**
   * Produces a bounded, confidence-gated quality signal for ModelRouter.
   * Returns null whenever evidence is below the minimum sample threshold or LOW confidence.
   */
  public getAdaptiveRoutingSignal(
    providerId: string,
    modelId: string,
    category: BenchmarkCategory,
    benchmarkVersion?: string,
  ): AdaptiveRoutingSignal | null {
    const records = this.listEvaluations({
      providerId,
      modelId,
      category,
      benchmarkVersion,
      limit: 500,
    });
    if (records.length === 0) return null;

    const targetVersion = benchmarkVersion ?? records[0]?.benchmarkVersion ?? "v1";
    const matched = records.filter((r) => r.benchmarkVersion === targetVersion);
    if (matched.length < this.minSamplesForAdaptiveRouting) {
      return null;
    }

    const metrics = this.computeCategoryMetrics(category, matched);
    if (metrics.confidence === "LOW") {
      return null;
    }

    // Bounded bonus in [-10, +15]: rewards proven quality & consistency, penalizes proven failure rate
    const rawBonus =
      (metrics.averageScore - 0.5) * 20 +
      (metrics.consistencyScore - 0.5) * 10 -
      metrics.failureRate * 15;
    const confidenceWeight = metrics.confidence === "HIGH" ? 1 : 0.6;
    const routingBonus = Math.max(-10, Math.min(15, round4(rawBonus * confidenceWeight)));

    return {
      providerId,
      modelId,
      category,
      benchmarkVersion: targetVersion,
      averageScore: metrics.averageScore,
      successRate: metrics.successRate,
      averageLatencyMs: metrics.averageLatencyMs,
      sampleCount: metrics.sampleCount,
      confidence: metrics.confidence,
      routingBonus,
      evidence: `benchmark=${targetVersion}, samples=${metrics.sampleCount}, avgScore=${metrics.averageScore}, confidence=${metrics.confidence}`,
    };
  }

  private computeCategoryMetrics(
    category: BenchmarkCategory,
    records: readonly ModelEvaluationRecord[],
  ): ModelCategoryMetrics {
    const sampleCount = records.length;
    const passedCount = records.filter((r) => r.passed).length;
    const latencies = records.map((r) => r.latencyMs);
    const ttfts = records.map((r) => r.timeToFirstTokenMs).filter((v): v is number => v !== null);
    const tps = records.map((r) => r.tokensPerSecond).filter((v): v is number => v !== null);
    const toolSamples = records.filter((r) => r.toolCallExpected && r.toolCallSucceeded !== null);
    const costAgg = aggregateCost(records);

    return {
      category,
      sampleCount,
      passedCount,
      successRate: sampleCount > 0 ? round4(passedCount / sampleCount) : 0,
      averageScore:
        sampleCount > 0 ? round4(records.reduce((s, r) => s + r.score, 0) / sampleCount) : 0,
      averageLatencyMs:
        sampleCount > 0 ? round4(latencies.reduce((a, b) => a + b, 0) / sampleCount) : 0,
      p95LatencyMs: percentile95(latencies),
      averageTimeToFirstTokenMs:
        ttfts.length > 0 ? round4(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
      averageTokensPerSecond:
        tps.length > 0 ? round4(tps.reduce((a, b) => a + b, 0) / tps.length) : null,
      averageCostPerTaskUsd: costAgg.avgCostUsd,
      costStatus: costAgg.costStatus,
      toolCallSuccessRate:
        toolSamples.length > 0
          ? round4(toolSamples.filter((r) => r.toolCallSucceeded).length / toolSamples.length)
          : null,
      failureRate: sampleCount > 0 ? round4((sampleCount - passedCount) / sampleCount) : 0,
      timeoutRate:
        sampleCount > 0 ? round4(records.filter((r) => r.timedOut).length / sampleCount) : 0,
      consistencyScore: computeConsistency(records),
      confidence: classifyConfidence(sampleCount),
    };
  }

  private computeProfileFromRecords(
    records: readonly ModelEvaluationRecord[],
  ): ModelPerformanceProfile {
    const sorted = [...records].sort((a, b) => b.executedAt.localeCompare(a.executedAt));
    const latest = sorted[0] as ModelEvaluationRecord;
    const totalSamples = records.length;
    const passed = records.filter((r) => r.passed).length;
    const tps = records.map((r) => r.tokensPerSecond).filter((v): v is number => v !== null);
    const costAgg = aggregateCost(records);

    const byCategory: Partial<Record<BenchmarkCategory, ModelCategoryMetrics>> = {};
    const catMap = new Map<BenchmarkCategory, ModelEvaluationRecord[]>();
    for (const r of records) {
      const arr = catMap.get(r.category) ?? [];
      arr.push(r);
      catMap.set(r.category, arr);
    }
    for (const [cat, list] of catMap.entries()) {
      byCategory[cat] = this.computeCategoryMetrics(cat, list);
    }

    return {
      providerId: latest.providerId,
      modelId: latest.modelId,
      modelVersion: latest.modelVersion,
      benchmarkVersion: latest.benchmarkVersion,
      totalSamples,
      overallSuccessRate: totalSamples > 0 ? round4(passed / totalSamples) : 0,
      overallAverageScore:
        totalSamples > 0 ? round4(records.reduce((s, r) => s + r.score, 0) / totalSamples) : 0,
      overallAverageLatencyMs:
        totalSamples > 0 ? round4(records.reduce((s, r) => s + r.latencyMs, 0) / totalSamples) : 0,
      overallAverageTokensPerSecond:
        tps.length > 0 ? round4(tps.reduce((a, b) => a + b, 0) / tps.length) : null,
      overallAverageCostUsd: costAgg.avgCostUsd,
      costStatus: costAgg.costStatus,
      overallFailureRate: totalSamples > 0 ? round4((totalSamples - passed) / totalSamples) : 0,
      overallConsistencyScore: computeConsistency(records),
      overallConfidence: classifyConfidence(totalSamples),
      byCategory,
      lastEvaluatedAt: latest.executedAt,
    };
  }

  private sanitizeEvaluation(record: ModelEvaluationRecord): ModelEvaluationRecord {
    return {
      ...record,
      id: record.id || crypto.randomUUID(),
      score: Math.max(0, Math.min(1, record.score)),
      evidence: redactText(record.evidence).slice(0, 500),
      failureInfo: record.failureInfo ? redactText(record.failureInfo).slice(0, 500) : null,
      // Never coerce UNKNOWN cost to 0
      actualCostUsd: record.costStatus === "UNKNOWN" ? null : record.actualCostUsd,
      estimatedCostUsd: record.costStatus === "UNKNOWN" ? null : record.estimatedCostUsd,
    };
  }
}
