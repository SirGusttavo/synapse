import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type { ProjectMetadata, ProjectRecord, ProjectStatus } from "../../kernel/work-types.js";
import { isSqliteBusyError } from "../database.js";

export interface ProjectListFilter {
  status?: ProjectStatus;
  includeArchived?: boolean;
}

export interface IProjectRepository {
  create(project: ProjectRecord): void;
  update(project: ProjectRecord): void;
  findById(id: string): ProjectRecord | null;
  findByRootPath(rootPath: string): ProjectRecord | null;
  list(filter?: ProjectListFilter): ProjectRecord[];
}

interface ProjectRow {
  id: string;
  name: string;
  root_path: string;
  description: string;
  status: string;
  policy_path: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

function parseProjectMetadata(raw: string): ProjectMetadata {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as ProjectMetadata;
    }
    return {};
  } catch {
    return {};
  }
}

function mapRowToProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    description: row.description,
    status: row.status as ProjectStatus,
    policyFilePath: row.policy_path,
    metadata: parseProjectMetadata(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

export class SqliteProjectRepository implements IProjectRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public create(project: ProjectRecord): void {
    try {
      this.db
        .prepare(
          `INSERT INTO projects (
            id, name, root_path, description, status, policy_path,
            metadata_json, created_at, updated_at, archived_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          project.id,
          project.name,
          project.rootPath,
          project.description,
          project.status,
          project.policyFilePath,
          JSON.stringify(project.metadata),
          project.createdAt,
          project.updatedAt,
          project.archivedAt,
        );
    } catch (error) {
      throw new StorageError(`Failed to insert project ${project.id}`, {
        details: {
          projectId: project.id,
          rootPath: project.rootPath,
          sqliteBusy: isSqliteBusyError(error),
        },
        cause: error,
      });
    }
  }

  public update(project: ProjectRecord): void {
    try {
      const result = this.db
        .prepare(
          `UPDATE projects SET
            name = ?,
            root_path = ?,
            description = ?,
            status = ?,
            policy_path = ?,
            metadata_json = ?,
            updated_at = ?,
            archived_at = ?
          WHERE id = ?`,
        )
        .run(
          project.name,
          project.rootPath,
          project.description,
          project.status,
          project.policyFilePath,
          JSON.stringify(project.metadata),
          project.updatedAt,
          project.archivedAt,
          project.id,
        );
      if (Number(result.changes) === 0) {
        throw new StorageError(`Project '${project.id}' not found for update`, {
          details: { projectId: project.id },
        });
      }
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to update project ${project.id}`, {
        details: { projectId: project.id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findById(id: string): ProjectRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
        | ProjectRow
        | undefined;
      return row ? mapRowToProject(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find project ${id}`, {
        details: { projectId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findByRootPath(rootPath: string): ProjectRecord | null {
    try {
      const sql =
        process.platform === "win32"
          ? "SELECT * FROM projects WHERE LOWER(root_path) = LOWER(?)"
          : "SELECT * FROM projects WHERE root_path = ?";
      const row = this.db.prepare(sql).get(rootPath) as ProjectRow | undefined;
      return row ? mapRowToProject(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find project by rootPath ${rootPath}`, {
        details: { rootPath, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public list(filter: ProjectListFilter = {}): ProjectRecord[] {
    try {
      const clauses: string[] = [];
      const params: string[] = [];

      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      } else if (!filter.includeArchived) {
        clauses.push("status != 'ARCHIVED'");
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM projects ${where} ORDER BY updated_at DESC, name ASC`)
        .all(...params) as unknown as ProjectRow[];
      return rows.map(mapRowToProject);
    } catch (error) {
      throw new StorageError("Failed to list projects", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
