import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  MemoryCategory,
  MemoryEntryRecord,
  MemoryEntryStatus,
  MemoryOrigin,
} from "../../kernel/work-types.js";
import { isSqliteBusyError } from "../database.js";

export interface MemoryQueryFilter {
  projectId: string;
  category?: MemoryCategory;
  categories?: MemoryCategory[];
  origin?: MemoryOrigin;
  workId?: string;
  includeInvalidated?: boolean;
  searchText?: string;
  limit?: number;
}

export interface IMemoryRepository {
  create(entry: MemoryEntryRecord): void;
  update(entry: MemoryEntryRecord): void;
  findById(id: string): MemoryEntryRecord | null;
  query(filter: MemoryQueryFilter): MemoryEntryRecord[];
}

interface MemoryRow {
  id: string;
  project_id: string;
  work_id: string | null;
  category: string;
  title: string;
  content: string;
  origin: string;
  source_ref: string;
  status: string;
  invalidated_reason: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
  invalidated_at: string | null;
}

function parseMetadata(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function mapRowToMemory(row: MemoryRow): MemoryEntryRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    workId: row.work_id,
    category: row.category as MemoryCategory,
    title: row.title,
    content: row.content,
    origin: row.origin as MemoryOrigin,
    sourceRef: row.source_ref,
    status: row.status as MemoryEntryStatus,
    invalidatedReason: row.invalidated_reason,
    metadata: parseMetadata(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    invalidatedAt: row.invalidated_at,
  };
}

export class SqliteMemoryRepository implements IMemoryRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public create(entry: MemoryEntryRecord): void {
    try {
      this.db
        .prepare(
          `INSERT INTO memory_entries (
            id, project_id, work_id, category, title, content, origin, source_ref,
            status, invalidated_reason, metadata_json, created_at, updated_at, invalidated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.projectId,
          entry.workId,
          entry.category,
          entry.title,
          entry.content,
          entry.origin,
          entry.sourceRef,
          entry.status,
          entry.invalidatedReason,
          JSON.stringify(entry.metadata),
          entry.createdAt,
          entry.updatedAt,
          entry.invalidatedAt,
        );
    } catch (error) {
      throw new StorageError(`Failed to insert memory entry ${entry.id}`, {
        details: {
          memoryId: entry.id,
          projectId: entry.projectId,
          sqliteBusy: isSqliteBusyError(error),
        },
        cause: error,
      });
    }
  }

  public update(entry: MemoryEntryRecord): void {
    try {
      const res = this.db
        .prepare(
          `UPDATE memory_entries SET
            category = ?,
            title = ?,
            content = ?,
            origin = ?,
            source_ref = ?,
            status = ?,
            invalidated_reason = ?,
            metadata_json = ?,
            updated_at = ?,
            invalidated_at = ?
          WHERE id = ? AND project_id = ?`,
        )
        .run(
          entry.category,
          entry.title,
          entry.content,
          entry.origin,
          entry.sourceRef,
          entry.status,
          entry.invalidatedReason,
          JSON.stringify(entry.metadata),
          entry.updatedAt,
          entry.invalidatedAt,
          entry.id,
          entry.projectId,
        );
      if (Number(res.changes) === 0) {
        throw new StorageError(
          `Memory entry '${entry.id}' not found in project '${entry.projectId}'`,
          {
            details: { memoryId: entry.id, projectId: entry.projectId },
          },
        );
      }
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to update memory entry ${entry.id}`, {
        details: { memoryId: entry.id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findById(id: string): MemoryEntryRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM memory_entries WHERE id = ?").get(id) as
        | MemoryRow
        | undefined;
      return row ? mapRowToMemory(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find memory entry ${id}`, {
        details: { memoryId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public query(filter: MemoryQueryFilter): MemoryEntryRecord[] {
    try {
      const clauses: string[] = ["project_id = ?"];
      const params: Array<string | number> = [filter.projectId];

      if (!filter.includeInvalidated) {
        clauses.push("status = 'ACTIVE'");
      }

      if (filter.category) {
        clauses.push("category = ?");
        params.push(filter.category);
      } else if (filter.categories && filter.categories.length > 0) {
        const placeholders = filter.categories.map(() => "?").join(", ");
        clauses.push(`category IN (${placeholders})`);
        params.push(...filter.categories);
      }

      if (filter.origin) {
        clauses.push("origin = ?");
        params.push(filter.origin);
      }

      if (filter.workId) {
        clauses.push("work_id = ?");
        params.push(filter.workId);
      }

      if (filter.searchText && filter.searchText.trim().length > 0) {
        const likePattern = `%${filter.searchText.trim()}%`;
        clauses.push("(title LIKE ? OR content LIKE ? OR source_ref LIKE ?)");
        params.push(likePattern, likePattern, likePattern);
      }

      const limit = filter.limit ?? 50;
      params.push(limit);

      const rows = this.db
        .prepare(
          `SELECT * FROM memory_entries
           WHERE ${clauses.join(" AND ")}
           ORDER BY updated_at DESC, created_at DESC
           LIMIT ?`,
        )
        .all(...params) as unknown as MemoryRow[];
      return rows.map(mapRowToMemory);
    } catch (error) {
      throw new StorageError(`Failed to query memories for project ${filter.projectId}`, {
        details: { projectId: filter.projectId, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
