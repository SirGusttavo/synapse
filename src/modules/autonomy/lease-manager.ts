import crypto from "node:crypto";
import os from "node:os";
import type { ProcessLeaseRecord } from "../../kernel/stage4-types.js";
import type { SqliteLeaseRepository } from "../../storage/index.js";

export interface LeaseHandle {
  leaseKey: string;
  ownerId: string;
  record: ProcessLeaseRecord;
  renew: (ttlMs?: number) => boolean;
  release: () => boolean;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Cross-process persistent lease coordinator backed by SQLite `BEGIN IMMEDIATE` transactions.
 * Coordinates single-instance daemon ownership and duplicate-proof scheduled job execution
 * across multiple OS processes sharing the same SYNAPSE workspace database.
 */
export class ProcessLeaseManager {
  public readonly defaultOwnerPrefix: string;
  private readonly hostname = os.hostname();

  constructor(
    private readonly repository: SqliteLeaseRepository,
    ownerPrefix = `pid-${process.pid}`,
  ) {
    this.defaultOwnerPrefix = ownerPrefix;
  }

  public tryAcquire(
    leaseKey: string,
    options?: {
      ownerId?: string;
      ttlMs?: number;
      nowIso?: string;
      metadata?: Record<string, unknown>;
      reclaimDeadLocalPid?: boolean;
    },
  ): { acquired: boolean; handle: LeaseHandle | null; currentHolder: ProcessLeaseRecord } {
    const ownerId = options?.ownerId ?? `${this.defaultOwnerPrefix}:${crypto.randomUUID()}`;
    const ttlMs = Math.max(1_000, options?.ttlMs ?? 30_000);

    // Optional stale local PID reclamation when same host holds lease for a dead process
    if (options?.reclaimDeadLocalPid !== false) {
      const existing = this.repository.get(leaseKey);
      if (
        existing &&
        existing.hostname === this.hostname &&
        existing.pid !== process.pid &&
        !isPidAlive(existing.pid)
      ) {
        this.repository.release(leaseKey, existing.ownerId);
      }
    }

    const res = this.repository.tryAcquire({
      leaseKey,
      ownerId,
      pid: process.pid,
      hostname: this.hostname,
      ttlMs,
      nowIso: options?.nowIso,
      metadata: options?.metadata,
    });

    if (!res.acquired) {
      return { acquired: false, handle: null, currentHolder: res.lease };
    }

    const handle: LeaseHandle = {
      leaseKey,
      ownerId,
      record: res.lease,
      renew: (nextTtlMs = ttlMs) => this.repository.renew(leaseKey, ownerId, nextTtlMs),
      release: () => this.repository.release(leaseKey, ownerId),
    };

    return { acquired: true, handle, currentHolder: res.lease };
  }

  public getLease(leaseKey: string): ProcessLeaseRecord | null {
    return this.repository.get(leaseKey);
  }

  public listActiveLeases(nowIso?: string): ProcessLeaseRecord[] {
    return this.repository.listActive(nowIso);
  }
}
