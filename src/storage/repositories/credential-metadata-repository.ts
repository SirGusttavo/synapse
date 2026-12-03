import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  CredentialMetadataRecord,
  CredentialVaultBackendId,
} from "../../kernel/stage3-types.js";
import { isSqliteBusyError } from "../database.js";

export interface ICredentialMetadataRepository {
  upsert(record: CredentialMetadataRecord): void;
  findByKey(key: string): CredentialMetadataRecord | null;
  list(): CredentialMetadataRecord[];
  delete(key: string): boolean;
}

interface CredentialRow {
  cred_key: string;
  provider_id: string | null;
  label: string;
  backend: string;
  created_at: string;
  updated_at: string;
}

function mapRow(row: CredentialRow): CredentialMetadataRecord {
  return {
    key: row.cred_key,
    providerId: row.provider_id,
    label: row.label,
    backend: row.backend as CredentialVaultBackendId,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persists metadata-only records for OS Credential Vault entries.
 * Secret values are NEVER accepted or stored by this repository.
 */
export class SqliteCredentialMetadataRepository implements ICredentialMetadataRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public upsert(record: CredentialMetadataRecord): void {
    try {
      this.db
        .prepare(
          `INSERT INTO credential_registry (cred_key, provider_id, label, backend, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(cred_key) DO UPDATE SET
             provider_id = excluded.provider_id,
             label = excluded.label,
             backend = excluded.backend,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.key,
          record.providerId,
          record.label,
          record.backend,
          record.createdAt,
          record.updatedAt,
        );
    } catch (error) {
      throw new StorageError(`Failed to save credential metadata '${record.key}'`, {
        details: { key: record.key, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public findByKey(key: string): CredentialMetadataRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM credential_registry WHERE cred_key = ?")
        .get(key) as CredentialRow | undefined;
      return row ? mapRow(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find credential metadata '${key}'`, {
        details: { key, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public list(): CredentialMetadataRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM credential_registry ORDER BY updated_at DESC, cred_key ASC")
        .all() as unknown as CredentialRow[];
      return rows.map(mapRow);
    } catch (error) {
      throw new StorageError("Failed to list credential metadata", {
        details: { sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  public delete(key: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM credential_registry WHERE cred_key = ?").run(key);
      return Number(res.changes) > 0;
    } catch (error) {
      throw new StorageError(`Failed to delete credential metadata '${key}'`, {
        details: { key, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }
}
