import type { DatabaseSync } from "node:sqlite";
import type {
  LongTermGoalMilestone,
  LongTermGoalRecord,
  LongTermGoalStatus,
  ModelPerformanceSummary,
  ModelRouteRuleRecord,
  ModelTaskProfile,
  ModelTelemetryRecord,
} from "../../kernel/stage5-types.js";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface RouteRuleRow {
  profile: string;
  preferred_provider_id: string | null;
  preferred_model: string | null;
  fallback_provider_ids_json: string;
  require_structured_output: number;
  require_tool_calling: number;
  require_streaming: number;
  require_embeddings: number;
  min_context_tokens: number | null;
  max_latency_ms: number | null;
  updated_at: string;
}

interface TelemetryRow {
  id: string;
  profile: string;
  provider_id: string;
  model: string;
  work_id: string | null;
  success: number;
  invalid_output: number;
  cancelled: number;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  error: string | null;
  recorded_at: string;
}

interface GoalRow {
  id: string;
  title: string;
  description: string;
  category: string;
  status: string;
  priority: string;
  project_ids_json: string;
  learning_goal_ids_json: string;
  work_ids_json: string;
  target_date: string | null;
  progress_percent: number;
  milestones_json: string;
  created_at: string;
  updated_at: string;
}

export class SqliteIntelligenceRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsertRouteRule(rule: ModelRouteRuleRecord): void {
    this.db
      .prepare(
        `INSERT INTO model_routing_rules (
          profile, preferred_provider_id, preferred_model, fallback_provider_ids_json,
          require_structured_output, require_tool_calling, require_streaming, require_embeddings,
          min_context_tokens, max_latency_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile) DO UPDATE SET
          preferred_provider_id = excluded.preferred_provider_id,
          preferred_model = excluded.preferred_model,
          fallback_provider_ids_json = excluded.fallback_provider_ids_json,
          require_structured_output = excluded.require_structured_output,
          require_tool_calling = excluded.require_tool_calling,
          require_streaming = excluded.require_streaming,
          require_embeddings = excluded.require_embeddings,
          min_context_tokens = excluded.min_context_tokens,
          max_latency_ms = excluded.max_latency_ms,
          updated_at = excluded.updated_at`,
      )
      .run(
        rule.profile,
        rule.preferredProviderId,
        rule.preferredModel,
        JSON.stringify(rule.fallbackProviderIds),
        rule.requireStructuredOutput ? 1 : 0,
        rule.requireToolCalling ? 1 : 0,
        rule.requireStreaming ? 1 : 0,
        rule.requireEmbeddings ? 1 : 0,
        rule.minContextTokens,
        rule.maxLatencyMs,
        rule.updatedAt,
      );
  }

  public listRouteRules(): ModelRouteRuleRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM model_routing_rules ORDER BY profile ASC")
      .all() as unknown as RouteRuleRow[];
    return rows.map((r) => ({
      profile: r.profile as ModelTaskProfile,
      preferredProviderId: r.preferred_provider_id,
      preferredModel: r.preferred_model,
      fallbackProviderIds: parseJson<string[]>(r.fallback_provider_ids_json, []),
      requireStructuredOutput: r.require_structured_output === 1,
      requireToolCalling: r.require_tool_calling === 1,
      requireStreaming: r.require_streaming === 1,
      requireEmbeddings: r.require_embeddings === 1,
      minContextTokens: r.min_context_tokens,
      maxLatencyMs: r.max_latency_ms,
      updatedAt: r.updated_at,
    }));
  }

  public getRouteRule(profile: ModelTaskProfile): ModelRouteRuleRecord | null {
    const r = this.db
      .prepare("SELECT * FROM model_routing_rules WHERE profile = ?")
      .get(profile) as unknown as RouteRuleRow | undefined;
    if (!r) return null;
    return {
      profile: r.profile as ModelTaskProfile,
      preferredProviderId: r.preferred_provider_id,
      preferredModel: r.preferred_model,
      fallbackProviderIds: parseJson<string[]>(r.fallback_provider_ids_json, []),
      requireStructuredOutput: r.require_structured_output === 1,
      requireToolCalling: r.require_tool_calling === 1,
      requireStreaming: r.require_streaming === 1,
      requireEmbeddings: r.require_embeddings === 1,
      minContextTokens: r.min_context_tokens,
      maxLatencyMs: r.max_latency_ms,
      updatedAt: r.updated_at,
    };
  }

  public recordTelemetry(entry: ModelTelemetryRecord): void {
    this.db
      .prepare(
        `INSERT INTO model_telemetry (
          id, profile, provider_id, model, work_id, success, invalid_output, cancelled,
          latency_ms, input_tokens, output_tokens, error, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.profile,
        entry.providerId,
        entry.model,
        entry.workId,
        entry.success ? 1 : 0,
        entry.invalidOutput ? 1 : 0,
        entry.cancelled ? 1 : 0,
        entry.latencyMs,
        entry.inputTokens,
        entry.outputTokens,
        entry.error,
        entry.recordedAt,
      );
  }

  public listTelemetry(filter?: {
    profile?: ModelTaskProfile;
    workId?: string;
    limit?: number;
  }): ModelTelemetryRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.profile) {
      clauses.push("profile = ?");
      params.push(filter.profile);
    }
    if (filter?.workId) {
      clauses.push("work_id = ?");
      params.push(filter.workId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 100;
    const rows = this.db
      .prepare(`SELECT * FROM model_telemetry ${where} ORDER BY recorded_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as TelemetryRow[];

    return rows.map((r) => ({
      id: r.id,
      profile: r.profile as ModelTaskProfile,
      providerId: r.provider_id,
      model: r.model,
      workId: r.work_id,
      success: r.success === 1,
      invalidOutput: r.invalid_output === 1,
      cancelled: r.cancelled === 1,
      latencyMs: r.latency_ms,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      error: r.error,
      recordedAt: r.recorded_at,
    }));
  }

  public summarizePerformance(): ModelPerformanceSummary[] {
    const rows = this.db
      .prepare(
        `SELECT provider_id, model, profile,
          COUNT(*) as total_calls,
          AVG(CASE WHEN success = 1 THEN 1.0 ELSE 0.0 END) as success_rate,
          AVG(CASE WHEN invalid_output = 1 THEN 1.0 ELSE 0.0 END) as invalid_rate,
          AVG(latency_ms) as avg_latency,
          SUM(input_tokens + output_tokens) as total_tokens
        FROM model_telemetry
        GROUP BY provider_id, model, profile
        ORDER BY total_calls DESC`,
      )
      .all() as unknown as Array<{
      provider_id: string;
      model: string;
      profile: string;
      total_calls: number;
      success_rate: number;
      invalid_rate: number;
      avg_latency: number;
      total_tokens: number;
    }>;

    return rows.map((r) => ({
      providerId: r.provider_id,
      model: r.model,
      profile: r.profile as ModelTaskProfile,
      totalCalls: r.total_calls,
      successRate: Math.round(r.success_rate * 1000) / 1000,
      invalidOutputRate: Math.round(r.invalid_rate * 1000) / 1000,
      avgLatencyMs: Math.round(r.avg_latency),
      totalTokens: r.total_tokens ?? 0,
    }));
  }

  public upsertLongTermGoal(goal: LongTermGoalRecord): void {
    this.db
      .prepare(
        `INSERT INTO long_term_goals (
          id, title, description, category, status, priority,
          project_ids_json, learning_goal_ids_json, work_ids_json,
          target_date, progress_percent, milestones_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          category = excluded.category,
          status = excluded.status,
          priority = excluded.priority,
          project_ids_json = excluded.project_ids_json,
          learning_goal_ids_json = excluded.learning_goal_ids_json,
          work_ids_json = excluded.work_ids_json,
          target_date = excluded.target_date,
          progress_percent = excluded.progress_percent,
          milestones_json = excluded.milestones_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        goal.id,
        goal.title,
        goal.description,
        goal.category,
        goal.status,
        goal.priority,
        JSON.stringify(goal.projectIds),
        JSON.stringify(goal.learningGoalIds),
        JSON.stringify(goal.workIds),
        goal.targetDate,
        goal.progressPercent,
        JSON.stringify(goal.milestones),
        goal.createdAt,
        goal.updatedAt,
      );
  }

  public findLongTermGoal(id: string): LongTermGoalRecord | null {
    const r = this.db.prepare("SELECT * FROM long_term_goals WHERE id = ?").get(id) as unknown as
      | GoalRow
      | undefined;
    return r ? this.mapGoal(r) : null;
  }

  public listLongTermGoals(status?: LongTermGoalStatus): LongTermGoalRecord[] {
    const rows = (status
      ? this.db
          .prepare("SELECT * FROM long_term_goals WHERE status = ? ORDER BY updated_at DESC")
          .all(status)
      : this.db
          .prepare("SELECT * FROM long_term_goals ORDER BY updated_at DESC")
          .all()) as unknown as GoalRow[];
    return rows.map((r) => this.mapGoal(r));
  }

  private mapGoal(r: GoalRow): LongTermGoalRecord {
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      category: r.category as LongTermGoalRecord["category"],
      status: r.status as LongTermGoalStatus,
      priority: r.priority as LongTermGoalRecord["priority"],
      projectIds: parseJson<string[]>(r.project_ids_json, []),
      learningGoalIds: parseJson<string[]>(r.learning_goal_ids_json, []),
      workIds: parseJson<string[]>(r.work_ids_json, []),
      targetDate: r.target_date,
      progressPercent: r.progress_percent,
      milestones: parseJson<LongTermGoalMilestone[]>(r.milestones_json, []),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}
