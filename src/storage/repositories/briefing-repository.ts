import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  DailyBriefingRecord,
  DailyBriefingSections,
  NotificationKind,
  NotificationPreferences,
  NotificationPriority,
  NotificationRecord,
} from "../../kernel/stage4-types.js";
import { isSqliteBusyError } from "../database.js";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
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

interface BriefingRow {
  id: string;
  period_start: string;
  period_end: string;
  title: string;
  sections_json: string;
  markdown: string;
  warnings_json: string;
  created_at: string;
}

function mapBriefing(r: BriefingRow): DailyBriefingRecord {
  return {
    id: r.id,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    title: r.title,
    sections: parseJson<DailyBriefingSections>(r.sections_json, {
      discoveries: [],
      knowledge: [],
      studies: [],
      projects: [],
      opportunities: [],
      attentionNeeded: [],
      nextSteps: [],
    }),
    markdown: r.markdown,
    warnings: parseJson<string[]>(r.warnings_json, []),
    createdAt: r.created_at,
  };
}

export class SqliteBriefingRepository {
  constructor(private readonly db: DatabaseSync) {}

  public save(briefing: DailyBriefingRecord): DailyBriefingRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO daily_briefings
           (id, period_start, period_end, title, sections_json, markdown, warnings_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          briefing.id,
          briefing.periodStart,
          briefing.periodEnd,
          briefing.title,
          JSON.stringify(briefing.sections),
          briefing.markdown,
          JSON.stringify(briefing.warnings),
          briefing.createdAt,
        );
      return briefing;
    } catch (err) {
      wrapDbError("briefing.save", err);
    }
  }

  public findById(id: string): DailyBriefingRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM daily_briefings WHERE id = ?").get(id) as
        | BriefingRow
        | undefined;
      return row ? mapBriefing(row) : null;
    } catch (err) {
      wrapDbError("briefing.findById", err);
    }
  }

  public getLatest(): DailyBriefingRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM daily_briefings ORDER BY created_at DESC LIMIT 1")
        .get() as BriefingRow | undefined;
      return row ? mapBriefing(row) : null;
    } catch (err) {
      wrapDbError("briefing.getLatest", err);
    }
  }

  public list(filter?: {
    since?: string;
    until?: string;
    q?: string;
    limit?: number;
  }): DailyBriefingRecord[] {
    try {
      const clauses: string[] = [];
      const args: Array<string | number> = [];
      if (filter?.since) {
        clauses.push("created_at >= ?");
        args.push(filter.since);
      }
      if (filter?.until) {
        clauses.push("created_at <= ?");
        args.push(filter.until);
      }
      if (filter?.q) {
        clauses.push("(title LIKE ? OR markdown LIKE ?)");
        const like = `%${filter.q}%`;
        args.push(like, like);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.min(100, Math.max(1, filter?.limit ?? 30));
      args.push(limit);
      const rows = this.db
        .prepare(`SELECT * FROM daily_briefings ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...args) as unknown as BriefingRow[];
      return rows.map(mapBriefing);
    } catch (err) {
      wrapDbError("briefing.list", err);
    }
  }
}

interface NotificationRow {
  id: string;
  kind: string;
  priority: string;
  title: string;
  message: string;
  entity_type: string | null;
  entity_id: string | null;
  source_url: string | null;
  read: number;
  dismissed: number;
  created_at: string;
}

function mapNotification(r: NotificationRow): NotificationRecord {
  return {
    id: r.id,
    kind: r.kind as NotificationKind,
    priority: r.priority as NotificationPriority,
    title: r.title,
    message: r.message,
    entityType: r.entity_type,
    entityId: r.entity_id,
    sourceUrl: r.source_url,
    read: Boolean(r.read),
    dismissed: Boolean(r.dismissed),
    createdAt: r.created_at,
  };
}

export class SqliteNotificationRepository {
  constructor(private readonly db: DatabaseSync) {}

  public create(rec: NotificationRecord): NotificationRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO notifications (
            id, kind, priority, title, message, entity_type, entity_id,
            source_url, read, dismissed, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.kind,
          rec.priority,
          rec.title,
          rec.message,
          rec.entityType,
          rec.entityId,
          rec.sourceUrl,
          rec.read ? 1 : 0,
          rec.dismissed ? 1 : 0,
          rec.createdAt,
        );
      return rec;
    } catch (err) {
      wrapDbError("notification.create", err);
    }
  }

  public list(filter?: {
    unreadOnly?: boolean;
    includeDismissed?: boolean;
    limit?: number;
  }): NotificationRecord[] {
    try {
      const clauses: string[] = [];
      if (!filter?.includeDismissed) {
        clauses.push("dismissed = 0");
      }
      if (filter?.unreadOnly) {
        clauses.push("read = 0");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.min(200, Math.max(1, filter?.limit ?? 60));
      const rows = this.db
        .prepare(`SELECT * FROM notifications ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(limit) as unknown as NotificationRow[];
      return rows.map(mapNotification);
    } catch (err) {
      wrapDbError("notification.list", err);
    }
  }

  public markRead(id: string): boolean {
    try {
      const res = this.db.prepare("UPDATE notifications SET read = 1 WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("notification.markRead", err);
    }
  }

  public dismiss(id: string): boolean {
    try {
      const res = this.db
        .prepare("UPDATE notifications SET dismissed = 1, read = 1 WHERE id = ?")
        .run(id);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("notification.dismiss", err);
    }
  }

  public getPreferences(): NotificationPreferences | null {
    try {
      const row = this.db
        .prepare("SELECT config_json FROM notification_preferences WHERE id = 'default'")
        .get() as { config_json: string } | undefined;
      return row ? (JSON.parse(row.config_json) as NotificationPreferences) : null;
    } catch (err) {
      wrapDbError("notification.getPreferences", err);
    }
  }

  public savePreferences(prefs: NotificationPreferences): NotificationPreferences {
    try {
      this.db
        .prepare(
          `INSERT INTO notification_preferences (id, config_json, updated_at)
           VALUES ('default', ?, ?)
           ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(prefs), prefs.updatedAt);
      return prefs;
    } catch (err) {
      wrapDbError("notification.savePreferences", err);
    }
  }
}
