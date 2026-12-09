import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StorageError } from "../kernel/errors.js";
import { ALL_MIGRATIONS, type Migration } from "./migrations/index.js";

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

export interface SynapseDatabaseOptions {
  busyTimeoutMs?: number;
}

/**
 * Detects SQLite lock contention errors (`SQLITE_BUSY` / `database is locked`).
 * Note: `PRAGMA busy_timeout` mitigates transient write contention, but does not replace
 * higher-level cross-process lease coordination for long-running background workers.
 */
export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const errRecord = error as {
    errcode?: unknown;
    errstr?: unknown;
    message?: unknown;
    code?: unknown;
  };
  if (errRecord.errcode === 5 || errRecord.errcode === 6) {
    return true;
  }
  const text = `${String(errRecord.errstr ?? "")} ${String(errRecord.code ?? "")} ${String(errRecord.message ?? "")}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(text);
}

/**
 * Windows Well-Known SIDs (locale-independent across pt-BR, en-US, etc.):
 * - S-1-5-18: NT AUTHORITY\SYSTEM (Local System)
 * - S-1-5-32-544: BUILTIN\Administrators (Administradores)
 */
const WIN_SYSTEM_SID = "*S-1-5-18";
const WIN_ADMINS_SID = "*S-1-5-32-544";

/**
 * Enforces owner-only directory permissions:
 * - On Windows (`win32`): strips inherited parent ACEs (`/inheritance:r`) and grants
 *   inheritable Full Control `(OI)(CI)F` exclusively to the current user account,
 *   `NT AUTHORITY\SYSTEM` (`*S-1-5-18`) and `BUILTIN\Administrators` (`*S-1-5-32-544`)
 *   via `icacls.exe` (`shell: false`). All SQLite files (`synapse.db`, `-wal`, `-shm`, `-journal`)
 *   created inside this directory automatically inherit this restricted DACL.
 * - On POSIX (`linux`/`darwin`): applies `chmod 0o700`.
 */
export function enforceRestrictiveDirectoryPermissions(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  if (process.platform === "win32") {
    const username = os.userInfo().username;
    execFileSync(
      "icacls.exe",
      [
        resolved,
        "/inheritance:r",
        "/grant:r",
        `${username}:(OI)(CI)F`,
        `${WIN_SYSTEM_SID}:(OI)(CI)F`,
        `${WIN_ADMINS_SID}:(OI)(CI)F`,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    return;
  }

  fs.chmodSync(resolved, 0o700);
}

/**
 * Enforces owner-only file permissions:
 * - On Windows (`win32`): strips inherited ACEs (`/inheritance:r`) and grants Full Control `:F`
 *   exclusively to the current user account, `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators`.
 * - On POSIX (`linux`/`darwin`): applies `chmod 0o600`.
 */
export function enforceRestrictiveFilePermissions(filePath: string): void {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return;
  }

  if (process.platform === "win32") {
    const username = os.userInfo().username;
    execFileSync(
      "icacls.exe",
      [
        resolved,
        "/inheritance:r",
        "/grant:r",
        `${username}:F`,
        `${WIN_SYSTEM_SID}:F`,
        `${WIN_ADMINS_SID}:F`,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    return;
  }

  fs.chmodSync(resolved, 0o600);
}

function resetWindowsFileToInheritedAcl(filePath: string): void {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return;
  }
  execFileSync("icacls.exe", [resolved, "/reset"], {
    stdio: "ignore",
    windowsHide: true,
  });
}

export class SynapseDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly busyTimeoutMs: number;
  private closed = false;

  constructor(
    dbPath: string,
    migrations: readonly Migration[] = ALL_MIGRATIONS,
    options: SynapseDatabaseOptions = {},
  ) {
    this.dbPath = dbPath;
    const requestedTimeout = options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
    if (!Number.isInteger(requestedTimeout) || requestedTimeout < 0) {
      throw new StorageError("SQLite busyTimeoutMs must be a non-negative integer", {
        details: { dbPath, busyTimeoutMs: requestedTimeout },
      });
    }
    this.busyTimeoutMs = requestedTimeout;

    try {
      let isDedicatedStateDir = false;
      let dbExistedBefore = false;

      if (dbPath !== ":memory:") {
        const resolvedDbPath = path.resolve(dbPath);
        const dir = path.dirname(resolvedDbPath);
        const dirExistedBefore = fs.existsSync(dir);
        dbExistedBefore = fs.existsSync(resolvedDbPath);
        isDedicatedStateDir = !dirExistedBefore || path.basename(dir).toLowerCase() === ".synapse";

        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (isDedicatedStateDir) {
          enforceRestrictiveDirectoryPermissions(dir);
        }
      }

      this.db = new DatabaseSync(dbPath);
      try {
        this.configurePragmas();
        this.runMigrations(migrations);
        this.restrictDatabaseFilePermissions(isDedicatedStateDir, dbExistedBefore);
      } catch (initError) {
        try {
          this.db.close();
          this.closed = true;
        } catch {
          // Ignore secondary close errors during failed startup
        }
        throw initError;
      }
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(`Failed to initialize SQLite database at ${dbPath}`, {
        details: { dbPath, sqliteBusy: isSqliteBusyError(error) },
        cause: error,
      });
    }
  }

  private restrictDatabaseFilePermissions(
    isDedicatedStateDir: boolean,
    dbExistedBefore: boolean,
  ): void {
    if (this.dbPath === ":memory:") {
      return;
    }

    const candidates = [
      this.dbPath,
      `${this.dbPath}-wal`,
      `${this.dbPath}-shm`,
      `${this.dbPath}-journal`,
    ];

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) {
        continue;
      }

      if (process.platform === "win32") {
        if (!isDedicatedStateDir) {
          enforceRestrictiveFilePermissions(candidate);
        } else if (dbExistedBefore) {
          // Ensure pre-existing database files drop any rogue explicit ACEs and inherit strictly from the hardened state directory
          resetWindowsFileToInheritedAcl(candidate);
        }
      } else {
        fs.chmodSync(candidate, 0o600);
      }
    }
  }

  private configurePragmas(): void {
    // Configure busy_timeout first so WAL switch and migrations wait instead of failing immediately on transient locks
    this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
  }

  private runMigrations(migrations: readonly Migration[]): void {
    const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);

    const appliedRows = this.db.prepare("SELECT version FROM schema_migrations").all() as Array<{
      version: number;
    }>;
    const appliedVersions = new Set(appliedRows.map((row) => row.version));

    const insertMigration = this.db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    );

    const beginSql = this.dbPath === ":memory:" ? "BEGIN" : "BEGIN IMMEDIATE";

    for (const migration of sortedMigrations) {
      if (appliedVersions.has(migration.version)) {
        continue;
      }

      this.db.exec(beginSql);
      try {
        // Re-check inside write transaction in case a concurrent connection applied this migration first
        const alreadyApplied = this.db
          .prepare("SELECT 1 FROM schema_migrations WHERE version = ?")
          .get(migration.version);
        if (!alreadyApplied) {
          this.db.exec(migration.sql);
          insertMigration.run(migration.version, migration.name, new Date().toISOString());
        }
        this.db.exec("COMMIT");
        appliedVersions.add(migration.version);
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure if transaction was already aborted by SQLite
        }
        throw new StorageError(`Migration ${migration.version} (${migration.name}) failed`, {
          details: {
            version: migration.version,
            name: migration.name,
            sqliteBusy: isSqliteBusyError(error),
          },
          cause: error,
        });
      }
    }
  }

  public isClosed(): boolean {
    return this.closed;
  }

  /**
   * Executes `fn` atomically inside a SQLite SAVEPOINT transaction (safe for nested calls).
   */
  public transaction<T>(fn: () => T): T {
    const savepoint = `sp_${Math.random().toString(36).slice(2, 10)}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Ignore rollback failure if transaction was already aborted by SQLite
      }
      throw error;
    }
  }

  public close(): void {
    if (!this.closed) {
      if (this.dbPath !== ":memory:") {
        try {
          this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
        } catch {
          // Best-effort WAL checkpoint before close
        }
      }
      this.db.close();
      this.closed = true;
    }
  }
}
