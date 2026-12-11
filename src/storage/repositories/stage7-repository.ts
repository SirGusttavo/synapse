import type {
  AgentContextRequirements,
  AgentExecutionLimits,
  AgentModelPreferences,
  AgentProfileRecord,
  AgentProfileStatus,
  AgentRole,
  AiExecutionAccountingRecord,
  AiExecutionStatus,
  CostClassification,
  ModelCapabilitySpec,
  ModelCatalogEntry,
  ModelPricingRecord,
  ModelPrivacyClass,
  ModelQualityTier,
  ModelSpeedTier,
  ModelTaskProfile,
  NormalizedProviderErrorCode,
  OrchestrationAutonomyLevel,
  OrchestrationCheckpointRecord,
  OrchestrationCheckpointState,
  OrchestrationHandoffRecord,
  OrchestrationRunRecord,
  OrchestrationRunStatus,
  OrchestrationStrategyKind,
  OrchestrationTaskNode,
  ProjectAiUsageSummary,
  ProviderKind,
  RoutingMode,
  TaskComplexityLevel,
} from "../../kernel/index.js";
import type { SynapseDatabase } from "../database.js";

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface AiAccountingFilter {
  projectId?: string;
  workOrderId?: string;
  workId?: string;
  providerId?: string;
  agentId?: string;
  sinceIso?: string;
  limit?: number;
}

export class SqliteStage7Repository {
  constructor(private readonly db: SynapseDatabase) {}

  // --- Model Catalog ---

  public upsertModel(entry: ModelCatalogEntry): ModelCatalogEntry {
    this.db.db
      .prepare(
        `INSERT INTO model_catalog (
          id, provider_id, provider_kind, display_name, family,
          quality_tier, speed_tier, privacy_class, is_paid,
          capabilities_json, pricing_json, enabled, deprecated, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_id, id) DO UPDATE SET
          provider_kind = excluded.provider_kind,
          display_name = excluded.display_name,
          family = excluded.family,
          quality_tier = excluded.quality_tier,
          speed_tier = excluded.speed_tier,
          privacy_class = excluded.privacy_class,
          is_paid = excluded.is_paid,
          capabilities_json = excluded.capabilities_json,
          pricing_json = excluded.pricing_json,
          enabled = excluded.enabled,
          deprecated = excluded.deprecated,
          source = excluded.source,
          updated_at = excluded.updated_at`,
      )
      .run(
        entry.id,
        entry.providerId,
        entry.providerKind,
        entry.displayName,
        entry.family,
        entry.qualityTier,
        entry.speedTier,
        entry.privacyClass,
        entry.isPaid ? 1 : 0,
        JSON.stringify(entry.capabilities),
        JSON.stringify(entry.pricing),
        entry.enabled ? 1 : 0,
        entry.deprecated ? 1 : 0,
        entry.source,
        entry.updatedAt,
      );
    return entry;
  }

  public getModel(providerId: string, modelId: string): ModelCatalogEntry | null {
    const row = this.db.db
      .prepare("SELECT * FROM model_catalog WHERE provider_id = ? AND id = ?")
      .get(providerId, modelId) as Record<string, unknown> | undefined;
    return row ? this.mapModelRow(row) : null;
  }

  public listModels(filter?: { providerId?: string; enabledOnly?: boolean }): ModelCatalogEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.providerId) {
      clauses.push("provider_id = ?");
      params.push(filter.providerId);
    }
    if (filter?.enabledOnly) {
      clauses.push("enabled = 1 AND deprecated = 0");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.db
      .prepare(`SELECT * FROM model_catalog ${where} ORDER BY provider_id ASC, id ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapModelRow(r));
  }

  private mapModelRow(row: Record<string, unknown>): ModelCatalogEntry {
    return {
      id: String(row.id),
      providerId: String(row.provider_id),
      providerKind: String(row.provider_kind) as ProviderKind,
      displayName: String(row.display_name),
      family: String(row.family),
      qualityTier: String(row.quality_tier) as ModelQualityTier,
      speedTier: String(row.speed_tier) as ModelSpeedTier,
      privacyClass: String(row.privacy_class) as ModelPrivacyClass,
      isPaid: Number(row.is_paid) === 1,
      capabilities: parseJson<ModelCapabilitySpec>(String(row.capabilities_json), {
        supportsToolCalling: false,
        supportsStreaming: false,
        supportsStructuredOutput: false,
        supportsReasoning: false,
        supportsVision: false,
        supportsAudio: false,
        supportsEmbeddings: false,
        contextWindowTokens: null,
        maxOutputTokens: null,
      }),
      pricing: parseJson<ModelPricingRecord>(String(row.pricing_json), {
        currency: "USD",
        inputPerMillionUsd: null,
        outputPerMillionUsd: null,
        source: "unknown",
        verifiedAt: null,
        verified: false,
      }),
      enabled: Number(row.enabled) === 1,
      deprecated: Number(row.deprecated) === 1,
      source: String(row.source) as ModelCatalogEntry["source"],
      updatedAt: String(row.updated_at),
    };
  }

  // --- AI Execution Accounting ---

  public recordAccounting(record: AiExecutionAccountingRecord): AiExecutionAccountingRecord {
    this.db.db
      .prepare(
        `INSERT INTO ai_execution_accounting (
          id, request_id, correlation_id, project_id, work_order_id, work_id, task_id, agent_id,
          provider_id, model_id, routing_mode, profile, status,
          estimated_input_tokens, input_tokens, output_tokens, thought_tokens, total_tokens,
          estimated_cost_usd, actual_cost_usd, cost_status, duration_ms, retries, fallback_used,
          error_code, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.requestId,
        record.correlationId,
        record.projectId,
        record.workOrderId,
        record.workId,
        record.taskId,
        record.agentId,
        record.providerId,
        record.modelId,
        record.routingMode,
        record.profile,
        record.status,
        record.estimatedInputTokens,
        record.inputTokens,
        record.outputTokens,
        record.thoughtTokens,
        record.totalTokens,
        record.estimatedCostUsd,
        record.actualCostUsd,
        record.costStatus,
        record.durationMs,
        record.retries,
        record.fallbackUsed ? 1 : 0,
        record.errorCode,
        record.recordedAt,
      );
    return record;
  }

  public listAccounting(filter: AiAccountingFilter = {}): AiExecutionAccountingRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.workOrderId) {
      clauses.push("work_order_id = ?");
      params.push(filter.workOrderId);
    }
    if (filter.workId) {
      clauses.push("work_id = ?");
      params.push(filter.workId);
    }
    if (filter.providerId) {
      clauses.push("provider_id = ?");
      params.push(filter.providerId);
    }
    if (filter.agentId) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.sinceIso) {
      clauses.push("recorded_at >= ?");
      params.push(filter.sinceIso);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rawLimit = filter.limit ?? 100;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(500, Math.floor(rawLimit)))
      : 100;
    const rows = this.db.db
      .prepare(`SELECT * FROM ai_execution_accounting ${where} ORDER BY recorded_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAccountingRow(r));
  }

  public summarizeUsage(
    filter: { projectId?: string; workOrderId?: string; sinceIso?: string } = {},
  ): ProjectAiUsageSummary {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.workOrderId) {
      clauses.push("work_order_id = ?");
      params.push(filter.workOrderId);
    }
    if (filter.sinceIso) {
      clauses.push("recorded_at >= ?");
      params.push(filter.sinceIso);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const rows = this.db.db
      .prepare(
        `SELECT
          provider_id,
          COUNT(*) AS total_requests,
          SUM(CASE WHEN status IN ('COMPLETED', 'FALLBACK_SUCCEEDED') THEN 1 ELSE 0 END) AS completed_requests,
          SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed_requests,
          SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled_requests,
          SUM(COALESCE(input_tokens, 0)) AS total_input_tokens,
          SUM(COALESCE(output_tokens, 0)) AS total_output_tokens,
          SUM(COALESCE(total_tokens, 0)) AS total_tokens,
          SUM(CASE WHEN total_tokens IS NULL THEN 1 ELSE 0 END) AS unknown_token_requests,
          SUM(CASE WHEN cost_status != 'UNKNOWN' AND actual_cost_usd IS NOT NULL THEN actual_cost_usd ELSE 0 END) AS known_cost_usd,
          SUM(CASE WHEN cost_status = 'UNKNOWN' OR actual_cost_usd IS NULL THEN 1 ELSE 0 END) AS unknown_cost_requests
        FROM ai_execution_accounting
        ${where}
        GROUP BY provider_id`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    const summary: ProjectAiUsageSummary = {
      projectId: filter.projectId ?? null,
      totalRequests: 0,
      completedRequests: 0,
      failedRequests: 0,
      cancelledRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      knownCostUsd: 0,
      unknownCostRequests: 0,
      unknownTokenRequests: 0,
      byProvider: {},
    };

    for (const row of rows) {
      const providerId = String(row.provider_id);
      const reqCount = Number(row.total_requests ?? 0);
      const completed = Number(row.completed_requests ?? 0);
      const failed = Number(row.failed_requests ?? 0);
      const cancelled = Number(row.cancelled_requests ?? 0);
      const inTok = Number(row.total_input_tokens ?? 0);
      const outTok = Number(row.total_output_tokens ?? 0);
      const totTok = Number(row.total_tokens ?? 0);
      const unkTok = Number(row.unknown_token_requests ?? 0);
      const providerCost = Math.round(Number(row.known_cost_usd ?? 0) * 1_000_000) / 1_000_000;
      const unkCost = Number(row.unknown_cost_requests ?? 0);

      summary.totalRequests += reqCount;
      summary.completedRequests += completed;
      summary.failedRequests += failed;
      summary.cancelledRequests += cancelled;
      summary.totalInputTokens += inTok;
      summary.totalOutputTokens += outTok;
      summary.totalTokens += totTok;
      summary.unknownTokenRequests += unkTok;
      summary.knownCostUsd += providerCost;
      summary.unknownCostRequests += unkCost;

      summary.byProvider[providerId] = {
        requests: reqCount,
        failedRequests: failed,
        tokens: totTok,
        knownCostUsd: providerCost,
        unknownCostRequests: unkCost,
      };
    }

    summary.knownCostUsd = Math.round(summary.knownCostUsd * 1_000_000) / 1_000_000;
    return summary;
  }

  private mapAccountingRow(row: Record<string, unknown>): AiExecutionAccountingRecord {
    return {
      id: String(row.id),
      requestId: String(row.request_id),
      correlationId: row.correlation_id ? String(row.correlation_id) : null,
      projectId: row.project_id ? String(row.project_id) : null,
      workOrderId: row.work_order_id ? String(row.work_order_id) : null,
      workId: row.work_id ? String(row.work_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      agentId: row.agent_id ? String(row.agent_id) : null,
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      routingMode: String(row.routing_mode) as RoutingMode,
      profile: String(row.profile) as ModelTaskProfile,
      status: String(row.status) as AiExecutionStatus,
      estimatedInputTokens: Number(row.estimated_input_tokens ?? 0),
      inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
      outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
      thoughtTokens: row.thought_tokens === null ? null : Number(row.thought_tokens),
      totalTokens: row.total_tokens === null ? null : Number(row.total_tokens),
      estimatedCostUsd: row.estimated_cost_usd === null ? null : Number(row.estimated_cost_usd),
      actualCostUsd: row.actual_cost_usd === null ? null : Number(row.actual_cost_usd),
      costStatus: String(row.cost_status) as CostClassification,
      durationMs: Number(row.duration_ms ?? 0),
      retries: Number(row.retries ?? 0),
      fallbackUsed: Number(row.fallback_used) === 1,
      errorCode: row.error_code ? (String(row.error_code) as NormalizedProviderErrorCode) : null,
      recordedAt: String(row.recorded_at),
    };
  }

  // --- Agent Profiles ---

  public upsertAgentProfile(profile: AgentProfileRecord): AgentProfileRecord {
    this.db.db
      .prepare(
        `INSERT INTO agent_profiles (
          id, actor_id, name, description, role, instructions,
          capabilities_json, restrictions_json, model_preferences_json,
          allowed_scopes_json, execution_limits_json, context_requirements_json,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          actor_id = excluded.actor_id,
          name = excluded.name,
          description = excluded.description,
          role = excluded.role,
          instructions = excluded.instructions,
          capabilities_json = excluded.capabilities_json,
          restrictions_json = excluded.restrictions_json,
          model_preferences_json = excluded.model_preferences_json,
          allowed_scopes_json = excluded.allowed_scopes_json,
          execution_limits_json = excluded.execution_limits_json,
          context_requirements_json = excluded.context_requirements_json,
          status = excluded.status,
          updated_at = excluded.updated_at`,
      )
      .run(
        profile.id,
        profile.actorId,
        profile.name,
        profile.description,
        profile.role,
        profile.instructions,
        JSON.stringify(profile.capabilities),
        JSON.stringify(profile.restrictions),
        JSON.stringify(profile.modelPreferences),
        JSON.stringify(profile.allowedScopes),
        JSON.stringify(profile.executionLimits),
        JSON.stringify(profile.contextRequirements),
        profile.status,
        profile.createdAt,
        profile.updatedAt,
      );
    return profile;
  }

  public getAgentProfile(id: string): AgentProfileRecord | null {
    const row = this.db.db.prepare("SELECT * FROM agent_profiles WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAgentRow(row) : null;
  }

  public listAgentProfiles(filter?: {
    role?: AgentRole;
    status?: AgentProfileStatus;
  }): AgentProfileRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.role) {
      clauses.push("role = ?");
      params.push(filter.role);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.db
      .prepare(`SELECT * FROM agent_profiles ${where} ORDER BY role ASC, name ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAgentRow(r));
  }

  private mapAgentRow(row: Record<string, unknown>): AgentProfileRecord {
    return {
      id: String(row.id),
      actorId: String(row.actor_id),
      name: String(row.name),
      description: String(row.description),
      role: String(row.role) as AgentRole,
      instructions: String(row.instructions),
      capabilities: parseJson<string[]>(String(row.capabilities_json), []),
      restrictions: parseJson<string[]>(String(row.restrictions_json), []),
      modelPreferences: parseJson<AgentModelPreferences>(String(row.model_preferences_json), {
        routingMode: "AUTO",
        preferredProfile: "CODE_ANALYSIS",
      }),
      allowedScopes: parseJson<string[]>(String(row.allowed_scopes_json), []),
      executionLimits: parseJson<AgentExecutionLimits>(String(row.execution_limits_json), {
        maxTokens: 16_000,
        maxDurationMs: 60_000,
        maxRetries: 1,
        maxToolCalls: 10,
      }),
      contextRequirements: parseJson<AgentContextRequirements>(
        String(row.context_requirements_json),
        {
          maxChars: 8_000,
          includeProjectMemories: true,
          includeKnowledge: true,
          includeUpstreamArtifacts: true,
        },
      ),
      status: String(row.status) as AgentProfileStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  // --- Orchestration Runs, Checkpoints & Handoffs ---

  public saveOrchestrationRun(run: OrchestrationRunRecord): OrchestrationRunRecord {
    this.db.transaction(() => {
      this.db.db
        .prepare(
          `INSERT INTO orchestration_runs (
            id, correlation_id, project_id, work_order_id, root_work_id,
            objective, complexity, strategy, autonomy_level, routing_mode,
            coordinator_agent_id, status, max_agents, max_handoff_depth,
            current_handoff_depth, nodes_json, review_verdict_id, review_approved,
            final_summary, total_tokens, known_cost_usd, unknown_cost_calls,
            created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            root_work_id = excluded.root_work_id,
            status = excluded.status,
            current_handoff_depth = excluded.current_handoff_depth,
            nodes_json = excluded.nodes_json,
            review_verdict_id = excluded.review_verdict_id,
            review_approved = excluded.review_approved,
            final_summary = excluded.final_summary,
            total_tokens = excluded.total_tokens,
            known_cost_usd = excluded.known_cost_usd,
            unknown_cost_calls = excluded.unknown_cost_calls,
            updated_at = excluded.updated_at,
            completed_at = excluded.completed_at`,
        )
        .run(
          run.id,
          run.correlationId,
          run.projectId,
          run.workOrderId,
          run.rootWorkId,
          run.objective,
          run.complexity,
          run.strategy,
          run.autonomyLevel,
          run.routingMode,
          run.coordinatorAgentId,
          run.status,
          run.maxAgents,
          run.maxHandoffDepth,
          run.currentHandoffDepth,
          JSON.stringify(run.nodes),
          run.reviewVerdictId,
          run.reviewApproved ? 1 : 0,
          run.finalSummary,
          run.totalTokens,
          run.knownCostUsd,
          run.unknownCostCalls,
          run.createdAt,
          run.updatedAt,
          run.completedAt,
        );
    });
    return run;
  }

  public getOrchestrationRun(id: string): OrchestrationRunRecord | null {
    const row = this.db.db.prepare("SELECT * FROM orchestration_runs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const handoffs = this.listHandoffs(id);
    return this.mapRunRow(row, handoffs);
  }

  public listOrchestrationRuns(filter?: {
    projectId?: string;
    workOrderId?: string;
    status?: OrchestrationRunStatus;
    limit?: number;
  }): OrchestrationRunRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.workOrderId) {
      clauses.push("work_order_id = ?");
      params.push(filter.workOrderId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    const rows = this.db.db
      .prepare(`SELECT * FROM orchestration_runs ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRunRow(r, this.listHandoffs(String(r.id))));
  }

  public recordCheckpoint(
    checkpoint: OrchestrationCheckpointRecord,
  ): OrchestrationCheckpointRecord {
    const res = this.db.db
      .prepare(
        `INSERT OR IGNORE INTO orchestration_checkpoints (
          id, run_id, task_key, state, idempotency_key,
          output_digest, output_summary, attempt_number, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        checkpoint.id,
        checkpoint.runId,
        checkpoint.taskKey,
        checkpoint.state,
        checkpoint.idempotencyKey,
        checkpoint.outputDigest,
        checkpoint.outputSummary,
        checkpoint.attemptNumber,
        checkpoint.createdAt,
      );
    if (res.changes === 0) {
      const existing = this.db.db
        .prepare(
          "SELECT * FROM orchestration_checkpoints WHERE run_id = ? AND task_key = ? AND idempotency_key = ?",
        )
        .get(checkpoint.runId, checkpoint.taskKey, checkpoint.idempotencyKey) as
        | Record<string, unknown>
        | undefined;
      if (existing) {
        return {
          id: String(existing.id),
          runId: String(existing.run_id),
          taskKey: String(existing.task_key),
          state: String(existing.state) as OrchestrationCheckpointState,
          idempotencyKey: String(existing.idempotency_key),
          outputDigest: existing.output_digest !== null ? String(existing.output_digest) : null,
          outputSummary: existing.output_summary !== null ? String(existing.output_summary) : null,
          attemptNumber: Number(existing.attempt_number ?? 1),
          createdAt: String(existing.created_at),
        };
      }
    }
    return checkpoint;
  }

  public listCheckpoints(runId: string): OrchestrationCheckpointRecord[] {
    const rows = this.db.db
      .prepare("SELECT * FROM orchestration_checkpoints WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      taskKey: String(row.task_key),
      state: String(row.state) as OrchestrationCheckpointState,
      idempotencyKey: String(row.idempotency_key),
      outputDigest: row.output_digest ? String(row.output_digest) : null,
      outputSummary: row.output_summary ? String(row.output_summary) : null,
      attemptNumber: Number(row.attempt_number ?? 1),
      createdAt: String(row.created_at),
    }));
  }

  public recordHandoff(handoff: OrchestrationHandoffRecord): OrchestrationHandoffRecord {
    this.db.db
      .prepare(
        `INSERT INTO orchestration_handoffs (
          id, run_id, from_agent_id, to_agent_id, from_task_key, to_task_key,
          depth, payload_summary, content_digest, redacted, untrusted_source,
          injection_checked, injection_blocked, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        handoff.id,
        handoff.runId,
        handoff.fromAgentId,
        handoff.toAgentId,
        handoff.fromTaskKey,
        handoff.toTaskKey,
        handoff.depth,
        handoff.payloadSummary,
        handoff.contentDigest,
        1,
        1,
        handoff.injectionChecked ? 1 : 0,
        handoff.injectionBlocked ? 1 : 0,
        handoff.createdAt,
      );
    return handoff;
  }

  public listHandoffs(runId: string): OrchestrationHandoffRecord[] {
    const rows = this.db.db
      .prepare("SELECT * FROM orchestration_handoffs WHERE run_id = ? ORDER BY created_at ASC")
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      fromAgentId: String(row.from_agent_id),
      toAgentId: String(row.to_agent_id),
      fromTaskKey: String(row.from_task_key),
      toTaskKey: String(row.to_task_key),
      depth: Number(row.depth ?? 0),
      payloadSummary: String(row.payload_summary),
      contentDigest: String(row.content_digest),
      redacted: true,
      untrustedSource: true,
      injectionChecked: Number(row.injection_checked) === 1,
      injectionBlocked: Number(row.injection_blocked) === 1,
      createdAt: String(row.created_at),
    }));
  }

  private mapRunRow(
    row: Record<string, unknown>,
    handoffs: OrchestrationHandoffRecord[],
  ): OrchestrationRunRecord {
    return {
      id: String(row.id),
      correlationId: String(row.correlation_id),
      projectId: String(row.project_id),
      workOrderId: String(row.work_order_id),
      rootWorkId: row.root_work_id ? String(row.root_work_id) : null,
      objective: String(row.objective),
      complexity: String(row.complexity) as TaskComplexityLevel,
      strategy: String(row.strategy) as OrchestrationStrategyKind,
      autonomyLevel: String(row.autonomy_level) as OrchestrationAutonomyLevel,
      routingMode: String(row.routing_mode) as RoutingMode,
      coordinatorAgentId: String(row.coordinator_agent_id),
      status: String(row.status) as OrchestrationRunStatus,
      maxAgents: Number(row.max_agents),
      maxHandoffDepth: Number(row.max_handoff_depth),
      currentHandoffDepth: Number(row.current_handoff_depth ?? 0),
      nodes: parseJson<OrchestrationTaskNode[]>(String(row.nodes_json), []),
      handoffs,
      reviewVerdictId: row.review_verdict_id ? String(row.review_verdict_id) : null,
      reviewApproved: Number(row.review_approved) === 1,
      finalSummary: row.final_summary ? String(row.final_summary) : null,
      totalTokens: row.total_tokens === null ? null : Number(row.total_tokens),
      knownCostUsd: Number(row.known_cost_usd ?? 0),
      unknownCostCalls: Number(row.unknown_cost_calls ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
  }
}
