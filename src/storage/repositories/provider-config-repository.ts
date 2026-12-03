import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  ConfiguredProviderType,
  ProviderConfigRecord,
  ProviderHealthReport,
} from "../../kernel/stage3-types.js";
import { isSqliteBusyError } from "../database.js";

export interface IProviderConfigRepository {
  upsert(record: ProviderConfigRecord): void;
  findById(id: string): ProviderConfigRecord | null;
  list(): ProviderConfigRecord[];
  setDefault(id: string, updatedAt?: string): ProviderConfigRecord;
  updateHealth(id: string, health: ProviderHealthReport, updatedAt?: string): void;
  delete(id: string): boolean;
}

interface ProviderConfigRow {
  id: string;
  type: string;
  display_name: string;
  base_url: string | null;
  default_model: string | null;
  timeout_ms: number;
  enabled: number;
  is_default: number;
  credential_ref: string | null;
  metadata_json: string;
  last_health_json: string | null;
  created_at: string;
  updated_at: string;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseHealth(raw: string | null): ProviderHealthReport | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as ProviderHealthReport;
  } catch {
    return null;
  }
}

function mapRow(row: ProviderConfigRow): ProviderConfigRecord {
  return {
    id: row.id,
    type: row.type as ConfiguredProviderType,
    displayName: row.display_name,
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    timeoutMs: row.timeout_ms,
    enabled: row.enabled === 1,
    isDefault: row.is_default === 1,
    credentialRef: row.credential_ref,
    metadata: parseJsonObject(row.metadata_json),
    lastHealth: parseHealth(row.last_health_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SqliteProviderConfigRepository implements IProviderConfigRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public upsert(record: ProviderConfigRecord): void {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (record.isDefault) {
          this.db
            .prepare("UPDATE provider_configs SET is_default = 0 WHERE id != ?")
            .run(record.id);
        }
        this.db
          .prepare(
            `INSERT INTO provider_configs (
              id, type, display_name, base_url, default_model, timeout_ms,
              enabled, is_default, credential_ref, metadata_json, last_health_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              type = excluded.type,
              display_name = excluded.display_name,
              base_url = excluded.base_url,
              default_model = excluded.default_model,
              timeout_ms = excluded.timeout_ms,
              enabled = excluded.enabled,
              is_default = excluded.is_default,
              credential_ref = excluded.credential_ref,
              metadata_json = excluded.metadata_json,
              last_health_json = COALESCE(excluded.last_health_json, provider_configs.last_health_json),
              updated_at = excluded.updated_at`,
          )
          .run(
            record.id,
            record.type,
            record.displayName,
            record.baseUrl,
            record.defaultModel,
            record.timeoutMs,
            record.enabled ? 1 : 0,
            record.isDefault ? 1 : 0,
            record.credentialRef,
            JSON.stringify(record.metadata),
            record.lastHealth ? JSON.stringify(record.lastHealth) : null,
            record.createdAt,
            record.updatedAt,
          );
        this.db.exec("COMMIT");
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    } catch (error) {
      throw new StorageError(`Failed to save provider config '${record.id}'`, {
        details: { providerId: record.id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findById(id: string): ProviderConfigRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM provider_configs WHERE id = ?").get(id) as
        | ProviderConfigRow
        | undefined;
      return row ? mapRow(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find provider config '${id}'`, {
        details: { providerId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public list(): ProviderConfigRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM provider_configs ORDER BY is_default DESC, display_name ASC")
        .all() as unknown as ProviderConfigRow[];
      return rows.map(mapRow);
    } catch (error) {
      throw new StorageError("Failed to list provider configs", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public setDefault(id: string, updatedAt = new Date().toISOString()): ProviderConfigRecord {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.findById(id);
        if (!existing) {
          throw new StorageError(`Provider config '${id}' not found`, {
            details: { providerId: id },
          });
        }
        this.db.prepare("UPDATE provider_configs SET is_default = 0").run();
        this.db
          .prepare("UPDATE provider_configs SET is_default = 1, updated_at = ? WHERE id = ?")
          .run(updatedAt, id);
        this.db.exec("COMMIT");
        return this.findById(id) as ProviderConfigRecord;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to set default provider '${id}'`, {
        details: { providerId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public updateHealth(
    id: string,
    health: ProviderHealthReport,
    updatedAt = new Date().toISOString(),
  ): void {
    try {
      this.db
        .prepare("UPDATE provider_configs SET last_health_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(health), updatedAt, id);
    } catch (error) {
      throw new StorageError(`Failed to update provider health '${id}'`, {
        details: { providerId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public delete(id: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM provider_configs WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    } catch (error) {
      throw new StorageError(`Failed to delete provider config '${id}'`, {
        details: { providerId: id, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
