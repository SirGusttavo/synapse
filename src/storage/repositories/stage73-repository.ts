import type {
  BenchmarkCategory,
  CostClassification,
  EvaluationMethodKind,
  EvidenceConfidenceLevel,
  ModelEvaluationRecord,
  ModelIntelligenceInsight,
  ModelIntelligenceInsightKind,
  ProviderCapabilitySupportState,
  ProviderCompatibilityRecord,
  ProviderKind,
  ProviderLocalityClass,
} from "../../kernel/index.js";
import type { SynapseDatabase } from "../database.js";

export interface ModelEvaluationFilter {
  providerId?: string;
  modelId?: string;
  modelVersion?: string;
  benchmarkVersion?: string;
  category?: BenchmarkCategory;
  scenarioId?: string;
  runId?: string;
  sinceIso?: string;
  limit?: number;
}

export interface ModelInsightFilter {
  providerId?: string;
  modelId?: string;
  kind?: ModelIntelligenceInsightKind;
  category?: BenchmarkCategory | "OVERALL";
  limit?: number;
}

export interface IStage73Repository {
  upsertCompatibility(record: ProviderCompatibilityRecord): void;
  listCompatibility(filter?: {
    providerId?: string;
    locality?: ProviderLocalityClass;
  }): ProviderCompatibilityRecord[];
  recordEvaluation(record: ModelEvaluationRecord): void;
  recordEvaluationsBatch(records: readonly ModelEvaluationRecord[]): void;
  listEvaluations(filter?: ModelEvaluationFilter): ModelEvaluationRecord[];
  saveInsightsBatch(insights: readonly ModelIntelligenceInsight[]): void;
  listInsights(filter?: ModelInsightFilter): ModelIntelligenceInsight[];
}

interface CompatibilityRow {
  provider_id: string;
  model_id: string;
  provider_kind: string;
  authentication: string;
  generation: string;
  streaming: string;
  tool_calling: string;
  cancellation: string;
  context_window_tokens: number | null;
  context_window_source: string;
  input_tokens: number | null;
  output_tokens: number | null;
  latency_ms: number | null;
  cost_usd: number | null;
  cost_status: string;
  locality: string;
  last_verified_at: string;
  evidence: string;
  confidence: string;
}

interface EvaluationRow {
  id: string;
  run_id: string;
  provider_id: string;
  model_id: string;
  model_version: string;
  benchmark_version: string;
  dataset_version: string;
  category: string;
  scenario_id: string;
  evaluation_method: string;
  passed: number;
  score: number;
  latency_ms: number;
  time_to_first_token_ms: number | null;
  tokens_per_second: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: number | null;
  actual_cost_usd: number | null;
  cost_status: string;
  tool_call_expected: number;
  tool_call_succeeded: number | null;
  policy_compliant: number | null;
  structured_output_valid: number | null;
  retries: number;
  timed_out: number;
  confidence: string;
  environment: string;
  evidence: string;
  failure_info: string | null;
  executed_at: string;
}

interface InsightRow {
  id: string;
  kind: string;
  severity: string;
  provider_id: string;
  model_id: string;
  category: string;
  benchmark_version: string;
  summary: string;
  baseline_value: number | null;
  current_value: number | null;
  delta_percent: number | null;
  sample_size: number;
  confidence: string;
  evidence: string;
  detected_at: string;
}

export class SqliteStage73Repository implements IStage73Repository {
  constructor(private readonly database: SynapseDatabase) {}

  public upsertCompatibility(record: ProviderCompatibilityRecord): void {
    this.database.db
      .prepare(`
        INSERT INTO provider_compatibility_matrix (
          provider_id, model_id, provider_kind,
          authentication, generation, streaming, tool_calling, cancellation,
          context_window_tokens, context_window_source,
          input_tokens, output_tokens, latency_ms,
          cost_usd, cost_status, locality,
          last_verified_at, evidence, confidence
        ) VALUES (
          ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?
        )
        ON CONFLICT(provider_id, model_id) DO UPDATE SET
          provider_kind = excluded.provider_kind,
          authentication = excluded.authentication,
          generation = excluded.generation,
          streaming = excluded.streaming,
          tool_calling = excluded.tool_calling,
          cancellation = excluded.cancellation,
          context_window_tokens = excluded.context_window_tokens,
          context_window_source = excluded.context_window_source,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          latency_ms = excluded.latency_ms,
          cost_usd = excluded.cost_usd,
          cost_status = excluded.cost_status,
          locality = excluded.locality,
          last_verified_at = excluded.last_verified_at,
          evidence = excluded.evidence,
          confidence = excluded.confidence
      `)
      .run(
        record.providerId,
        record.modelId,
        record.providerKind,
        record.authentication,
        record.generation,
        record.streaming,
        record.toolCalling,
        record.cancellation,
        record.contextWindowTokens,
        record.contextWindowSource,
        record.inputTokens,
        record.outputTokens,
        record.latencyMs,
        record.costUsd,
        record.costStatus,
        record.locality,
        record.lastVerifiedAt,
        record.evidence,
        record.confidence,
      );
  }

  public listCompatibility(filter?: {
    providerId?: string;
    locality?: ProviderLocalityClass;
  }): ProviderCompatibilityRecord[] {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter?.providerId) {
      clauses.push("provider_id = ?");
      params.push(filter.providerId);
    }
    if (filter?.locality) {
      clauses.push("locality = ?");
      params.push(filter.locality);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database.db
      .prepare(
        `SELECT * FROM provider_compatibility_matrix ${where} ORDER BY provider_id ASC, model_id ASC`,
      )
      .all(...params) as unknown as CompatibilityRow[];

    return rows.map((r) => ({
      providerId: r.provider_id,
      providerKind: r.provider_kind as ProviderKind,
      modelId: r.model_id,
      authentication: r.authentication as ProviderCapabilitySupportState,
      generation: r.generation as ProviderCapabilitySupportState,
      streaming: r.streaming as ProviderCapabilitySupportState,
      toolCalling: r.tool_calling as ProviderCapabilitySupportState,
      cancellation: r.cancellation as ProviderCapabilitySupportState,
      contextWindowTokens: r.context_window_tokens,
      contextWindowSource: r.context_window_source,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      latencyMs: r.latency_ms,
      costUsd: r.cost_usd,
      costStatus: r.cost_status as CostClassification,
      locality: r.locality as ProviderLocalityClass,
      lastVerifiedAt: r.last_verified_at,
      evidence: r.evidence,
      confidence: r.confidence as EvidenceConfidenceLevel,
    }));
  }

  public recordEvaluation(record: ModelEvaluationRecord): void {
    this.insertEvaluationRow(record);
  }

  public recordEvaluationsBatch(records: readonly ModelEvaluationRecord[]): void {
    if (records.length === 0) return;
    this.database.transaction(() => {
      for (const record of records) {
        this.insertEvaluationRow(record);
      }
    });
  }

  private insertEvaluationRow(record: ModelEvaluationRecord): void {
    this.database.db
      .prepare(`
        INSERT OR REPLACE INTO model_evaluation_history (
          id, run_id, provider_id, model_id, model_version,
          benchmark_version, dataset_version, category, scenario_id, evaluation_method,
          passed, score, latency_ms, time_to_first_token_ms, tokens_per_second,
          input_tokens, output_tokens, estimated_cost_usd, actual_cost_usd, cost_status,
          tool_call_expected, tool_call_succeeded, policy_compliant, structured_output_valid,
          retries, timed_out, confidence, environment, evidence, failure_info, executed_at
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?
        )
      `)
      .run(
        record.id,
        record.runId,
        record.providerId,
        record.modelId,
        record.modelVersion,
        record.benchmarkVersion,
        record.datasetVersion,
        record.category,
        record.scenarioId,
        record.evaluationMethod,
        record.passed ? 1 : 0,
        record.score,
        record.latencyMs,
        record.timeToFirstTokenMs,
        record.tokensPerSecond,
        record.inputTokens,
        record.outputTokens,
        record.estimatedCostUsd,
        record.actualCostUsd,
        record.costStatus,
        record.toolCallExpected ? 1 : 0,
        record.toolCallSucceeded === null ? null : record.toolCallSucceeded ? 1 : 0,
        record.policyCompliant === null ? null : record.policyCompliant ? 1 : 0,
        record.structuredOutputValid === null ? null : record.structuredOutputValid ? 1 : 0,
        record.retries,
        record.timedOut ? 1 : 0,
        record.confidence,
        record.environment,
        record.evidence,
        record.failureInfo,
        record.executedAt,
      );
  }

  public listEvaluations(filter: ModelEvaluationFilter = {}): ModelEvaluationRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.providerId) {
      clauses.push("provider_id = ?");
      params.push(filter.providerId);
    }
    if (filter.modelId) {
      clauses.push("model_id = ?");
      params.push(filter.modelId);
    }
    if (filter.modelVersion) {
      clauses.push("model_version = ?");
      params.push(filter.modelVersion);
    }
    if (filter.benchmarkVersion) {
      clauses.push("benchmark_version = ?");
      params.push(filter.benchmarkVersion);
    }
    if (filter.category) {
      clauses.push("category = ?");
      params.push(filter.category);
    }
    if (filter.scenarioId) {
      clauses.push("scenario_id = ?");
      params.push(filter.scenarioId);
    }
    if (filter.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.sinceIso) {
      clauses.push("executed_at >= ?");
      params.push(filter.sinceIso);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit =
      filter.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(5_000, Math.trunc(filter.limit)))
        : 1_000;
    params.push(limit);

    const rows = this.database.db
      .prepare(
        `SELECT * FROM model_evaluation_history ${where} ORDER BY executed_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as unknown as EvaluationRow[];

    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      providerId: r.provider_id,
      modelId: r.model_id,
      modelVersion: r.model_version,
      benchmarkVersion: r.benchmark_version,
      datasetVersion: r.dataset_version,
      category: r.category as BenchmarkCategory,
      scenarioId: r.scenario_id,
      evaluationMethod: r.evaluation_method as EvaluationMethodKind,
      passed: r.passed === 1,
      score: r.score,
      latencyMs: r.latency_ms,
      timeToFirstTokenMs: r.time_to_first_token_ms,
      tokensPerSecond: r.tokens_per_second,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      estimatedCostUsd: r.estimated_cost_usd,
      actualCostUsd: r.actual_cost_usd,
      costStatus: r.cost_status as CostClassification,
      toolCallExpected: r.tool_call_expected === 1,
      toolCallSucceeded: r.tool_call_succeeded === null ? null : r.tool_call_succeeded === 1,
      policyCompliant: r.policy_compliant === null ? null : r.policy_compliant === 1,
      structuredOutputValid:
        r.structured_output_valid === null ? null : r.structured_output_valid === 1,
      retries: r.retries,
      timedOut: r.timed_out === 1,
      confidence: r.confidence as EvidenceConfidenceLevel,
      environment: r.environment,
      evidence: r.evidence,
      failureInfo: r.failure_info,
      executedAt: r.executed_at,
    }));
  }

  public saveInsightsBatch(insights: readonly ModelIntelligenceInsight[]): void {
    if (insights.length === 0) return;
    this.database.transaction(() => {
      const stmt = this.database.db.prepare(`
        INSERT OR REPLACE INTO model_intelligence_insights (
          id, kind, severity, provider_id, model_id, category,
          benchmark_version, summary, baseline_value, current_value,
          delta_percent, sample_size, confidence, evidence, detected_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ins of insights) {
        stmt.run(
          ins.id,
          ins.kind,
          ins.severity,
          ins.providerId,
          ins.modelId,
          ins.category,
          ins.benchmarkVersion,
          ins.summary,
          ins.baselineValue,
          ins.currentValue,
          ins.deltaPercent,
          ins.sampleSize,
          ins.confidence,
          ins.evidence,
          ins.detectedAt,
        );
      }
    });
  }

  public listInsights(filter: ModelInsightFilter = {}): ModelIntelligenceInsight[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.providerId) {
      clauses.push("provider_id = ?");
      params.push(filter.providerId);
    }
    if (filter.modelId) {
      clauses.push("model_id = ?");
      params.push(filter.modelId);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.category) {
      clauses.push("category = ?");
      params.push(filter.category);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit =
      filter.limit !== undefined && Number.isFinite(filter.limit)
        ? Math.max(1, Math.min(500, Math.trunc(filter.limit)))
        : 100;
    params.push(limit);

    const rows = this.database.db
      .prepare(
        `SELECT * FROM model_intelligence_insights ${where} ORDER BY detected_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as unknown as InsightRow[];

    return rows.map((r) => ({
      id: r.id,
      kind: r.kind as ModelIntelligenceInsightKind,
      severity: r.severity as ModelIntelligenceInsight["severity"],
      providerId: r.provider_id,
      modelId: r.model_id,
      category: r.category as BenchmarkCategory | "OVERALL",
      benchmarkVersion: r.benchmark_version,
      summary: r.summary,
      baselineValue: r.baseline_value,
      currentValue: r.current_value,
      deltaPercent: r.delta_percent,
      sampleSize: r.sample_size,
      confidence: r.confidence as EvidenceConfidenceLevel,
      evidence: r.evidence,
      detectedAt: r.detected_at,
    }));
  }
}
