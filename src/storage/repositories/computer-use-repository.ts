import type { DatabaseSync } from "node:sqlite";
import type {
  ActionVerificationResult,
  BrowserSessionRecord,
  BrowserSessionStatus,
  ComputerUseActionRecord,
  ComputerUseActionType,
  ComputerUseRiskLevel,
  DomainPolicyConfig,
  PromptInjectionReport,
  WindowsStartupConfig,
  WindowsStartupMode,
} from "../../kernel/stage5-types.js";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const DEFAULT_DOMAIN_POLICY: DomainPolicyConfig = {
  allowedDomains: [
    "nodejs.org",
    "sqlite.org",
    "www.sqlite.org",
    "github.com",
    "developer.mozilla.org",
    "docs.python.org",
    "typescriptlang.org",
    "www.typescriptlang.org",
  ],
  blockedDomains: ["169.254.169.254", "metadata.google.internal", "metadata.goog"],
  allowDownloads: false,
  maxRedirects: 5,
  maxSessionMinutes: 15,
  maxStepsPerSession: 40,
  requireApprovalForUnknownDomains: true,
  updatedAt: new Date(0).toISOString(),
};

interface PolicyRow {
  id: string;
  allowed_domains_json: string;
  blocked_domains_json: string;
  allow_downloads: number;
  max_redirects: number;
  max_session_minutes: number;
  max_steps_per_session: number;
  require_approval_unknown_domains: number;
  updated_at: string;
}

interface SessionRow {
  id: string;
  project_id: string | null;
  work_id: string | null;
  status: string;
  current_url: string | null;
  title: string | null;
  allowed_domains_json: string;
  steps_executed: number;
  started_at: string;
  expires_at: string;
  stopped_at: string | null;
  error: string | null;
}

interface ActionRow {
  id: string;
  session_id: string | null;
  project_id: string | null;
  work_id: string | null;
  action_type: string;
  target: string;
  risk_level: string;
  approval_id: string | null;
  approval_status: string;
  status: string;
  verification_json: string | null;
  injection_json: string;
  screenshot_path: string | null;
  result_json: string;
  error: string | null;
  created_at: string;
}

interface StartupRow {
  id: string;
  task_name: string;
  enabled: number;
  mode: string;
  node_path: string;
  cli_path: string;
  workspace_path: string;
  last_boot_at: string | null;
  last_error: string | null;
  installed_at: string | null;
  updated_at: string;
}

export class SqliteComputerUseRepository {
  constructor(private readonly db: DatabaseSync) {}

  public getDomainPolicy(): DomainPolicyConfig {
    const row = this.db
      .prepare("SELECT * FROM computer_use_policies WHERE id = 'default'")
      .get() as unknown as PolicyRow | undefined;
    if (!row) {
      return { ...DEFAULT_DOMAIN_POLICY };
    }
    return {
      allowedDomains: parseJson<string[]>(
        row.allowed_domains_json,
        DEFAULT_DOMAIN_POLICY.allowedDomains,
      ),
      blockedDomains: parseJson<string[]>(
        row.blocked_domains_json,
        DEFAULT_DOMAIN_POLICY.blockedDomains,
      ),
      allowDownloads: row.allow_downloads === 1,
      maxRedirects: row.max_redirects,
      maxSessionMinutes: row.max_session_minutes,
      maxStepsPerSession: row.max_steps_per_session,
      requireApprovalForUnknownDomains: row.require_approval_unknown_domains === 1,
      updatedAt: row.updated_at,
    };
  }

  public saveDomainPolicy(patch: Partial<DomainPolicyConfig>): DomainPolicyConfig {
    const current = this.getDomainPolicy();
    const merged: DomainPolicyConfig = {
      allowedDomains: patch.allowedDomains ?? current.allowedDomains,
      blockedDomains: patch.blockedDomains ?? current.blockedDomains,
      allowDownloads: patch.allowDownloads ?? current.allowDownloads,
      maxRedirects: patch.maxRedirects ?? current.maxRedirects,
      maxSessionMinutes: patch.maxSessionMinutes ?? current.maxSessionMinutes,
      maxStepsPerSession: patch.maxStepsPerSession ?? current.maxStepsPerSession,
      requireApprovalForUnknownDomains:
        patch.requireApprovalForUnknownDomains ?? current.requireApprovalForUnknownDomains,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO computer_use_policies (
          id, allowed_domains_json, blocked_domains_json, allow_downloads,
          max_redirects, max_session_minutes, max_steps_per_session,
          require_approval_unknown_domains, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          allowed_domains_json = excluded.allowed_domains_json,
          blocked_domains_json = excluded.blocked_domains_json,
          allow_downloads = excluded.allow_downloads,
          max_redirects = excluded.max_redirects,
          max_session_minutes = excluded.max_session_minutes,
          max_steps_per_session = excluded.max_steps_per_session,
          require_approval_unknown_domains = excluded.require_approval_unknown_domains,
          updated_at = excluded.updated_at`,
      )
      .run(
        JSON.stringify(merged.allowedDomains),
        JSON.stringify(merged.blockedDomains),
        merged.allowDownloads ? 1 : 0,
        merged.maxRedirects,
        merged.maxSessionMinutes,
        merged.maxStepsPerSession,
        merged.requireApprovalForUnknownDomains ? 1 : 0,
        merged.updatedAt,
      );
    return merged;
  }

  public upsertSession(session: BrowserSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO browser_sessions (
          id, project_id, work_id, status, current_url, title,
          allowed_domains_json, steps_executed, started_at, expires_at, stopped_at, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          current_url = excluded.current_url,
          title = excluded.title,
          allowed_domains_json = excluded.allowed_domains_json,
          steps_executed = excluded.steps_executed,
          expires_at = excluded.expires_at,
          stopped_at = excluded.stopped_at,
          error = excluded.error`,
      )
      .run(
        session.id,
        session.projectId,
        session.workId,
        session.status,
        session.currentUrl,
        session.title,
        JSON.stringify(session.allowedDomains),
        session.stepsExecuted,
        session.startedAt,
        session.expiresAt,
        session.stoppedAt,
        session.error,
      );
  }

  public findSession(id: string): BrowserSessionRecord | null {
    const row = this.db.prepare("SELECT * FROM browser_sessions WHERE id = ?").get(id) as unknown as
      | SessionRow
      | undefined;
    return row ? this.mapSession(row) : null;
  }

  public listSessions(status?: BrowserSessionStatus, limit = 30): BrowserSessionRecord[] {
    const rows = (status
      ? this.db
          .prepare(
            "SELECT * FROM browser_sessions WHERE status = ? ORDER BY started_at DESC LIMIT ?",
          )
          .all(status, limit)
      : this.db
          .prepare("SELECT * FROM browser_sessions ORDER BY started_at DESC LIMIT ?")
          .all(limit)) as unknown as SessionRow[];
    return rows.map((r) => this.mapSession(r));
  }

  public saveAction(action: ComputerUseActionRecord): void {
    this.db
      .prepare(
        `INSERT INTO computer_use_actions (
          id, session_id, project_id, work_id, action_type, target, risk_level,
          approval_id, approval_status, status, verification_json, injection_json,
          screenshot_path, result_json, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          approval_id = excluded.approval_id,
          approval_status = excluded.approval_status,
          status = excluded.status,
          verification_json = excluded.verification_json,
          injection_json = excluded.injection_json,
          screenshot_path = excluded.screenshot_path,
          result_json = excluded.result_json,
          error = excluded.error`,
      )
      .run(
        action.id,
        action.sessionId,
        action.projectId,
        action.workId,
        action.actionType,
        action.target,
        action.riskLevel,
        action.approvalId,
        action.approvalStatus,
        action.status,
        action.verification ? JSON.stringify(action.verification) : null,
        JSON.stringify(action.promptInjection),
        action.screenshotPath,
        JSON.stringify(action.result),
        action.error,
        action.createdAt,
      );
  }

  public findActionById(id: string): ComputerUseActionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM computer_use_actions WHERE id = ?")
      .get(id) as unknown as ActionRow | undefined;
    return row ? this.mapAction(row) : null;
  }

  public updateActionApproval(params: {
    id: string;
    approvalStatus: ComputerUseActionRecord["approvalStatus"];
    status: ComputerUseActionRecord["status"];
    result: Record<string, unknown>;
    error: string | null;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE computer_use_actions
         SET approval_status = ?, status = ?, result_json = ?, error = ?
         WHERE id = ?`,
      )
      .run(
        params.approvalStatus,
        params.status,
        JSON.stringify(params.result),
        params.error,
        params.id,
      );
    return Number(res.changes) > 0;
  }

  public listActions(filter?: {
    sessionId?: string;
    status?: ComputerUseActionRecord["status"];
    since?: string;
    limit?: number;
  }): ComputerUseActionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.since) {
      clauses.push("created_at >= ?");
      params.push(filter.since);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 60;
    const rows = this.db
      .prepare(`SELECT * FROM computer_use_actions ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as ActionRow[];
    return rows.map((r) => this.mapAction(r));
  }

  public getStartupConfig(): WindowsStartupConfig | null {
    const row = this.db
      .prepare("SELECT * FROM windows_startup_config WHERE id = 'default'")
      .get() as unknown as StartupRow | undefined;
    if (!row) return null;
    return {
      taskName: row.task_name,
      enabled: row.enabled === 1,
      mode: row.mode as WindowsStartupMode,
      nodePath: row.node_path,
      cliPath: row.cli_path,
      workspacePath: row.workspace_path,
      lastBootAt: row.last_boot_at,
      lastError: row.last_error,
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
    };
  }

  public saveStartupConfig(config: WindowsStartupConfig): void {
    this.db
      .prepare(
        `INSERT INTO windows_startup_config (
          id, task_name, enabled, mode, node_path, cli_path, workspace_path,
          last_boot_at, last_error, installed_at, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          task_name = excluded.task_name,
          enabled = excluded.enabled,
          mode = excluded.mode,
          node_path = excluded.node_path,
          cli_path = excluded.cli_path,
          workspace_path = excluded.workspace_path,
          last_boot_at = excluded.last_boot_at,
          last_error = excluded.last_error,
          installed_at = excluded.installed_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        config.taskName,
        config.enabled ? 1 : 0,
        config.mode,
        config.nodePath,
        config.cliPath,
        config.workspacePath,
        config.lastBootAt,
        config.lastError,
        config.installedAt,
        config.updatedAt,
      );
  }

  private mapSession(row: SessionRow): BrowserSessionRecord {
    return {
      id: row.id,
      projectId: row.project_id,
      workId: row.work_id,
      status: row.status as BrowserSessionStatus,
      currentUrl: row.current_url,
      title: row.title,
      allowedDomains: parseJson<string[]>(row.allowed_domains_json, []),
      stepsExecuted: row.steps_executed,
      startedAt: row.started_at,
      expiresAt: row.expires_at,
      stoppedAt: row.stopped_at,
      error: row.error,
    };
  }

  private mapAction(row: ActionRow): ComputerUseActionRecord {
    return {
      id: row.id,
      sessionId: row.session_id,
      projectId: row.project_id,
      workId: row.work_id,
      actionType: row.action_type as ComputerUseActionType,
      target: row.target,
      riskLevel: row.risk_level as ComputerUseRiskLevel,
      approvalId: row.approval_id,
      approvalStatus: row.approval_status as ComputerUseActionRecord["approvalStatus"],
      status: row.status as ComputerUseActionRecord["status"],
      verification: parseJson<ActionVerificationResult | null>(row.verification_json, null),
      promptInjection: parseJson<PromptInjectionReport>(row.injection_json, {
        detected: false,
        severity: "NONE",
        patterns: [],
        excerpt: null,
      }),
      screenshotPath: row.screenshot_path,
      result: parseJson<Record<string, unknown>>(row.result_json, {}),
      error: row.error,
      createdAt: row.created_at,
    };
  }
}
