import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  AutonomyMode,
  DaemonRunState,
  DaemonStateRecord,
  MissedRunPolicy,
  ProcessLeaseRecord,
  ResourceLimitsConfig,
  ResourceUsageRecord,
  ScheduleJobKind,
  ScheduleKind,
  ScheduleRecord,
  ScheduleRunRecord,
  ScheduleRunStatus,
  ScheduleStatus,
} from "../../kernel/stage4-types.js";
import { isSqliteBusyError } from "../database.js";

function parseJsonObj(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function wrapDbError(op: string, cause: unknown): never {
  throw new StorageError(
    isSqliteBusyError(cause)
      ? `SQLite busy while executing ${op}`
      : `Storage failure during ${op}: ${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

// --- Process Leases & Daemon State ---

interface LeaseRow {
  lease_key: string;
  owner_id: string;
  pid: number;
  hostname: string;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  metadata_json: string;
}

function mapLeaseRow(r: LeaseRow): ProcessLeaseRecord {
  return {
    leaseKey: r.lease_key,
    ownerId: r.owner_id,
    pid: r.pid,
    hostname: r.hostname,
    acquiredAt: r.acquired_at,
    heartbeatAt: r.heartbeat_at,
    expiresAt: r.expires_at,
    metadata: parseJsonObj(r.metadata_json),
  };
}

export class SqliteLeaseRepository {
  constructor(private readonly db: DatabaseSync) {}

  public tryAcquire(params: {
    leaseKey: string;
    ownerId: string;
    pid: number;
    hostname: string;
    ttlMs: number;
    nowIso?: string;
    metadata?: Record<string, unknown>;
  }): { acquired: boolean; lease: ProcessLeaseRecord } {
    const nowMs = params.nowIso ? Date.parse(params.nowIso) : Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + Math.max(1000, params.ttlMs)).toISOString();
    const metaJson = JSON.stringify(params.metadata ?? {});

    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.db
          .prepare("SELECT * FROM process_leases WHERE lease_key = ?")
          .get(params.leaseKey) as LeaseRow | undefined;

        if (existing && existing.owner_id !== params.ownerId && existing.expires_at > now) {
          this.db.exec("COMMIT");
          return { acquired: false, lease: mapLeaseRow(existing) };
        }

        if (existing) {
          this.db
            .prepare(
              `UPDATE process_leases
               SET owner_id = ?, pid = ?, hostname = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?, metadata_json = ?
               WHERE lease_key = ?`,
            )
            .run(
              params.ownerId,
              params.pid,
              params.hostname,
              existing.owner_id === params.ownerId ? existing.acquired_at : now,
              now,
              expiresAt,
              metaJson,
              params.leaseKey,
            );
        } else {
          this.db
            .prepare(
              `INSERT INTO process_leases
               (lease_key, owner_id, pid, hostname, acquired_at, heartbeat_at, expires_at, metadata_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              params.leaseKey,
              params.ownerId,
              params.pid,
              params.hostname,
              now,
              now,
              expiresAt,
              metaJson,
            );
        }

        const updated = this.db
          .prepare("SELECT * FROM process_leases WHERE lease_key = ?")
          .get(params.leaseKey) as unknown as LeaseRow;
        this.db.exec("COMMIT");
        return { acquired: true, lease: mapLeaseRow(updated) };
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      wrapDbError("lease.tryAcquire", err);
    }
  }

  public renew(leaseKey: string, ownerId: string, ttlMs: number, nowIso?: string): boolean {
    const nowMs = nowIso ? Date.parse(nowIso) : Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + Math.max(1000, ttlMs)).toISOString();
    try {
      const res = this.db
        .prepare(
          `UPDATE process_leases SET heartbeat_at = ?, expires_at = ?
           WHERE lease_key = ? AND owner_id = ?`,
        )
        .run(now, expiresAt, leaseKey, ownerId);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("lease.renew", err);
    }
  }

  public release(leaseKey: string, ownerId: string): boolean {
    try {
      const res = this.db
        .prepare("DELETE FROM process_leases WHERE lease_key = ? AND owner_id = ?")
        .run(leaseKey, ownerId);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("lease.release", err);
    }
  }

  public get(leaseKey: string): ProcessLeaseRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM process_leases WHERE lease_key = ?")
        .get(leaseKey) as LeaseRow | undefined;
      return row ? mapLeaseRow(row) : null;
    } catch (err) {
      wrapDbError("lease.get", err);
    }
  }

  public listActive(nowIso = new Date().toISOString()): ProcessLeaseRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM process_leases WHERE expires_at > ? ORDER BY acquired_at ASC")
        .all(nowIso) as unknown as LeaseRow[];
      return rows.map(mapLeaseRow);
    } catch (err) {
      wrapDbError("lease.listActive", err);
    }
  }

  public saveDaemonState(state: DaemonStateRecord): DaemonStateRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO daemon_state
           (id, pid, state, started_at, last_heartbeat_at, stopped_at, autonomy_mode, active_runs, last_error, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             pid = excluded.pid,
             state = excluded.state,
             started_at = excluded.started_at,
             last_heartbeat_at = excluded.last_heartbeat_at,
             stopped_at = excluded.stopped_at,
             autonomy_mode = excluded.autonomy_mode,
             active_runs = excluded.active_runs,
             last_error = excluded.last_error,
             metadata_json = excluded.metadata_json`,
        )
        .run(
          state.id,
          state.pid,
          state.state,
          state.startedAt,
          state.lastHeartbeatAt,
          state.stoppedAt,
          state.autonomyMode,
          state.activeRuns,
          state.lastError,
          JSON.stringify(state.metadata),
        );
      return state;
    } catch (err) {
      wrapDbError("daemon.saveState", err);
    }
  }

  public getDaemonState(id = "default"): DaemonStateRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM daemon_state WHERE id = ?").get(id) as
        | {
            id: string;
            pid: number | null;
            state: string;
            started_at: string | null;
            last_heartbeat_at: string | null;
            stopped_at: string | null;
            autonomy_mode: string;
            active_runs: number;
            last_error: string | null;
            metadata_json: string;
          }
        | undefined;
      if (!row) return null;
      return {
        id: row.id,
        pid: row.pid,
        state: row.state as DaemonRunState,
        startedAt: row.started_at,
        lastHeartbeatAt: row.last_heartbeat_at,
        stoppedAt: row.stopped_at,
        autonomyMode: row.autonomy_mode as AutonomyMode,
        activeRuns: row.active_runs,
        lastError: row.last_error,
        metadata: parseJsonObj(row.metadata_json),
      };
    } catch (err) {
      wrapDbError("daemon.getState", err);
    }
  }
}

// --- Schedules & Runs ---

interface ScheduleRow {
  id: string;
  name: string;
  objective: string;
  job_kind: string;
  schedule_kind: string;
  status: string;
  project_id: string | null;
  autonomy_mode: string;
  allowed_provider_id: string | null;
  approval_policy: string;
  missed_run_policy: string;
  timezone: string;
  interval_minutes: number | null;
  time_of_day: string | null;
  day_of_week: number | null;
  run_at: string | null;
  event_trigger: string | null;
  max_duration_ms: number;
  max_retries: number;
  payload_json: string;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
  created_at: string;
  updated_at: string;
}

function mapScheduleRow(r: ScheduleRow): ScheduleRecord {
  return {
    id: r.id,
    name: r.name,
    objective: r.objective,
    jobKind: r.job_kind as ScheduleJobKind,
    scheduleKind: r.schedule_kind as ScheduleKind,
    status: r.status as ScheduleStatus,
    projectId: r.project_id,
    autonomyMode: r.autonomy_mode as AutonomyMode,
    allowedProviderId: r.allowed_provider_id,
    approvalPolicy: r.approval_policy as ScheduleRecord["approvalPolicy"],
    missedRunPolicy: r.missed_run_policy as MissedRunPolicy,
    timezone: r.timezone,
    intervalMinutes: r.interval_minutes,
    timeOfDay: r.time_of_day,
    dayOfWeek: r.day_of_week,
    runAt: r.run_at,
    eventTrigger: r.event_trigger,
    maxDurationMs: r.max_duration_ms,
    maxRetries: r.max_retries,
    payload: parseJsonObj(r.payload_json),
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    lastRunStatus: r.last_run_status as ScheduleRunStatus | null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  idempotency_key: string;
  scheduled_for: string;
  status: string;
  attempt: number;
  work_id: string | null;
  lease_owner: string | null;
  summary: string | null;
  error: string | null;
  started_at: string;
  completed_at: string | null;
}

function mapScheduleRunRow(r: ScheduleRunRow): ScheduleRunRecord {
  return {
    id: r.id,
    scheduleId: r.schedule_id,
    idempotencyKey: r.idempotency_key,
    scheduledFor: r.scheduled_for,
    status: r.status as ScheduleRunStatus,
    attempt: r.attempt,
    workId: r.work_id,
    leaseOwner: r.lease_owner,
    summary: r.summary,
    error: r.error,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  };
}

export class SqliteSchedulerRepository {
  constructor(private readonly db: DatabaseSync) {}

  public saveSchedule(record: ScheduleRecord): ScheduleRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO schedules (
            id, name, objective, job_kind, schedule_kind, status, project_id,
            autonomy_mode, allowed_provider_id, approval_policy, missed_run_policy,
            timezone, interval_minutes, time_of_day, day_of_week, run_at, event_trigger,
            max_duration_ms, max_retries, payload_json, next_run_at, last_run_at,
            last_run_status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            objective = excluded.objective,
            job_kind = excluded.job_kind,
            schedule_kind = excluded.schedule_kind,
            status = excluded.status,
            project_id = excluded.project_id,
            autonomy_mode = excluded.autonomy_mode,
            allowed_provider_id = excluded.allowed_provider_id,
            approval_policy = excluded.approval_policy,
            missed_run_policy = excluded.missed_run_policy,
            timezone = excluded.timezone,
            interval_minutes = excluded.interval_minutes,
            time_of_day = excluded.time_of_day,
            day_of_week = excluded.day_of_week,
            run_at = excluded.run_at,
            event_trigger = excluded.event_trigger,
            max_duration_ms = excluded.max_duration_ms,
            max_retries = excluded.max_retries,
            payload_json = excluded.payload_json,
            next_run_at = excluded.next_run_at,
            last_run_at = excluded.last_run_at,
            last_run_status = excluded.last_run_status,
            updated_at = excluded.updated_at`,
        )
        .run(
          record.id,
          record.name,
          record.objective,
          record.jobKind,
          record.scheduleKind,
          record.status,
          record.projectId,
          record.autonomyMode,
          record.allowedProviderId,
          record.approvalPolicy,
          record.missedRunPolicy,
          record.timezone,
          record.intervalMinutes,
          record.timeOfDay,
          record.dayOfWeek,
          record.runAt,
          record.eventTrigger,
          record.maxDurationMs,
          record.maxRetries,
          JSON.stringify(record.payload),
          record.nextRunAt,
          record.lastRunAt,
          record.lastRunStatus,
          record.createdAt,
          record.updatedAt,
        );
      return record;
    } catch (err) {
      wrapDbError("scheduler.saveSchedule", err);
    }
  }

  public findScheduleById(id: string): ScheduleRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
        | ScheduleRow
        | undefined;
      return row ? mapScheduleRow(row) : null;
    } catch (err) {
      wrapDbError("scheduler.findScheduleById", err);
    }
  }

  public listSchedules(filter?: {
    status?: ScheduleStatus;
    projectId?: string;
    eventTrigger?: string;
  }): ScheduleRecord[] {
    try {
      const clauses: string[] = [];
      const args: string[] = [];
      if (filter?.status) {
        clauses.push("status = ?");
        args.push(filter.status);
      }
      if (filter?.projectId) {
        clauses.push("project_id = ?");
        args.push(filter.projectId);
      }
      if (filter?.eventTrigger) {
        clauses.push("event_trigger = ?");
        args.push(filter.eventTrigger);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM schedules ${where} ORDER BY created_at DESC`)
        .all(...args) as unknown as ScheduleRow[];
      return rows.map(mapScheduleRow);
    } catch (err) {
      wrapDbError("scheduler.listSchedules", err);
    }
  }

  public listDueSchedules(nowIso: string): ScheduleRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM schedules
           WHERE status = 'ACTIVE' AND next_run_at IS NOT NULL AND next_run_at <= ?
           ORDER BY next_run_at ASC`,
        )
        .all(nowIso) as unknown as ScheduleRow[];
      return rows.map(mapScheduleRow);
    } catch (err) {
      wrapDbError("scheduler.listDueSchedules", err);
    }
  }

  public deleteSchedule(id: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("scheduler.deleteSchedule", err);
    }
  }

  public createRunIfNotExists(run: ScheduleRunRecord): {
    created: boolean;
    run: ScheduleRunRecord;
  } {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.db
          .prepare("SELECT * FROM schedule_runs WHERE idempotency_key = ?")
          .get(run.idempotencyKey) as ScheduleRunRow | undefined;
        if (existing) {
          this.db.exec("COMMIT");
          return { created: false, run: mapScheduleRunRow(existing) };
        }
        this.db
          .prepare(
            `INSERT INTO schedule_runs (
              id, schedule_id, idempotency_key, scheduled_for, status, attempt,
              work_id, lease_owner, summary, error, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            run.id,
            run.scheduleId,
            run.idempotencyKey,
            run.scheduledFor,
            run.status,
            run.attempt,
            run.workId,
            run.leaseOwner,
            run.summary,
            run.error,
            run.startedAt,
            run.completedAt,
          );
        this.db.exec("COMMIT");
        return { created: true, run };
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      wrapDbError("scheduler.createRunIfNotExists", err);
    }
  }

  public updateRun(run: ScheduleRunRecord): ScheduleRunRecord {
    try {
      this.db
        .prepare(
          `UPDATE schedule_runs
           SET status = ?, attempt = ?, work_id = ?, lease_owner = ?, summary = ?, error = ?, completed_at = ?
           WHERE id = ?`,
        )
        .run(
          run.status,
          run.attempt,
          run.workId,
          run.leaseOwner,
          run.summary,
          run.error,
          run.completedAt,
          run.id,
        );
      return run;
    } catch (err) {
      wrapDbError("scheduler.updateRun", err);
    }
  }

  public listRuns(filter?: {
    scheduleId?: string;
    status?: ScheduleRunStatus;
    limit?: number;
  }): ScheduleRunRecord[] {
    try {
      const clauses: string[] = [];
      const args: Array<string | number> = [];
      if (filter?.scheduleId) {
        clauses.push("schedule_id = ?");
        args.push(filter.scheduleId);
      }
      if (filter?.status) {
        clauses.push("status = ?");
        args.push(filter.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.min(200, Math.max(1, filter?.limit ?? 50));
      args.push(limit);
      const rows = this.db
        .prepare(`SELECT * FROM schedule_runs ${where} ORDER BY started_at DESC LIMIT ?`)
        .all(...args) as unknown as ScheduleRunRow[];
      return rows.map(mapScheduleRunRow);
    } catch (err) {
      wrapDbError("scheduler.listRuns", err);
    }
  }

  public countRunningRuns(): number {
    try {
      const row = this.db
        .prepare("SELECT COUNT(*) as cnt FROM schedule_runs WHERE status = 'RUNNING'")
        .get() as { cnt: number };
      return Number(row?.cnt ?? 0);
    } catch (err) {
      wrapDbError("scheduler.countRunningRuns", err);
    }
  }
}

// --- Resource Limits & Telemetry ---

export class SqliteResourceRepository {
  constructor(private readonly db: DatabaseSync) {}

  public getLimits(): ResourceLimitsConfig | null {
    try {
      const row = this.db
        .prepare("SELECT config_json FROM resource_limits WHERE id = 'default'")
        .get() as { config_json: string } | undefined;
      if (!row) return null;
      return JSON.parse(row.config_json) as ResourceLimitsConfig;
    } catch (err) {
      wrapDbError("resource.getLimits", err);
    }
  }

  public saveLimits(config: ResourceLimitsConfig): ResourceLimitsConfig {
    try {
      this.db
        .prepare(
          `INSERT INTO resource_limits (id, config_json, updated_at)
           VALUES ('default', ?, ?)
           ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(config), config.updatedAt);
      return config;
    } catch (err) {
      wrapDbError("resource.saveLimits", err);
    }
  }

  public recordUsage(record: ResourceUsageRecord): ResourceUsageRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO resource_usage_log (
            id, job_id, work_id, provider_id, category, duration_ms,
            download_bytes, tokens_used, estimated_cost_usd, cpu_percent,
            memory_rss_mb, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.jobId,
          record.workId,
          record.providerId,
          record.category,
          record.durationMs,
          record.downloadBytes,
          record.tokensUsed,
          record.estimatedCostUsd,
          record.cpuPercent,
          record.memoryRssMb,
          record.recordedAt,
        );
      return record;
    } catch (err) {
      wrapDbError("resource.recordUsage", err);
    }
  }

  public summarizeSince(sinceIso: string): {
    tokensUsed: number;
    downloadBytes: number;
    estimatedCostUsd: number;
    totalDurationMs: number;
    entries: number;
  } {
    try {
      const row = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(tokens_used), 0) AS tokens_used,
             COALESCE(SUM(download_bytes), 0) AS download_bytes,
             COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd,
             COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
             COUNT(*) AS entries
           FROM resource_usage_log WHERE recorded_at >= ?`,
        )
        .get(sinceIso) as {
        tokens_used: number;
        download_bytes: number;
        estimated_cost_usd: number;
        total_duration_ms: number;
        entries: number;
      };
      return {
        tokensUsed: Number(row.tokens_used ?? 0),
        downloadBytes: Number(row.download_bytes ?? 0),
        estimatedCostUsd: Number(row.estimated_cost_usd ?? 0),
        totalDurationMs: Number(row.total_duration_ms ?? 0),
        entries: Number(row.entries ?? 0),
      };
    } catch (err) {
      wrapDbError("resource.summarizeSince", err);
    }
  }

  public listUsage(limit = 50): ResourceUsageRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM resource_usage_log ORDER BY recorded_at DESC LIMIT ?")
        .all(Math.min(200, Math.max(1, limit))) as unknown as Array<{
        id: string;
        job_id: string | null;
        work_id: string | null;
        provider_id: string | null;
        category: string;
        duration_ms: number;
        download_bytes: number;
        tokens_used: number;
        estimated_cost_usd: number;
        cpu_percent: number | null;
        memory_rss_mb: number;
        recorded_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        jobId: r.job_id,
        workId: r.work_id,
        providerId: r.provider_id,
        category: r.category as ResourceUsageRecord["category"],
        durationMs: r.duration_ms,
        downloadBytes: r.download_bytes,
        tokensUsed: r.tokens_used,
        estimatedCostUsd: r.estimated_cost_usd,
        cpuPercent: r.cpu_percent,
        memoryRssMb: r.memory_rss_mb,
        recordedAt: r.recorded_at,
      }));
    } catch (err) {
      wrapDbError("resource.listUsage", err);
    }
  }
}
