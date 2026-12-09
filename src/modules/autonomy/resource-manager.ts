import crypto from "node:crypto";
import os from "node:os";
import { z } from "zod";
import { ResourceLimitError, ValidationError } from "../../kernel/errors.js";
import type {
  ResourceLimitsConfig,
  ResourceUsageRecord,
  ResourceUsageSnapshot,
} from "../../kernel/stage4-types.js";
import type { SqliteResourceRepository } from "../../storage/index.js";

export const DEFAULT_RESOURCE_LIMITS: Omit<ResourceLimitsConfig, "updatedAt"> = {
  maxConcurrentJobs: 2,
  maxJobDurationMs: 120_000,
  maxRetries: 2,
  maxDownloadBytes: 2 * 1024 * 1024, // 2 MiB per fetch/item
  maxDailyTokens: 250_000,
  allowedStartHour: 0,
  allowedEndHour: 23,
  allowedProviders: [],
  allowPaidProviders: false,
  autoPauseOnLimit: true,
};

export const UpdateResourceLimitsSchema = z
  .object({
    maxConcurrentJobs: z.number().int().min(1).max(16).optional(),
    maxJobDurationMs: z.number().int().min(5_000).max(3_600_000).optional(),
    maxRetries: z.number().int().min(0).max(10).optional(),
    maxDownloadBytes: z
      .number()
      .int()
      .min(1024)
      .max(50 * 1024 * 1024)
      .optional(),
    maxDailyTokens: z.number().int().min(1_000).max(50_000_000).optional(),
    allowedStartHour: z.number().int().min(0).max(23).optional(),
    allowedEndHour: z.number().int().min(0).max(23).optional(),
    allowedProviders: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
    allowPaidProviders: z.boolean().optional(),
    autoPauseOnLimit: z.boolean().optional(),
  })
  .strict();

export type UpdateResourceLimitsInput = z.input<typeof UpdateResourceLimitsSchema>;

export function isWithinAllowedHours(
  startHour: number,
  endHour: number,
  now: Date = new Date(),
): boolean {
  const hour = now.getHours();
  if (startHour === 0 && endHour === 23) return true;
  if (startHour <= endHour) {
    return hour >= startHour && hour <= endHour;
  }
  // Overnight window e.g. 22..06
  return hour >= startHour || hour <= endHour;
}

export class ResourceManager {
  private activeConcurrentJobs = 0;
  private unknownCostEventsDay = "";
  private unknownCostEventsCount = 0;
  private knownCostEventsCount = 0;
  private unknownTokenEventsCount = 0;
  private knownTokenEventsCount = 0;

  constructor(private readonly repository: SqliteResourceRepository) {}

  private ensureDayBucket(now: Date = new Date()): void {
    const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    if (this.unknownCostEventsDay !== dayKey) {
      this.unknownCostEventsDay = dayKey;
      this.unknownCostEventsCount = 0;
      this.knownCostEventsCount = 0;
      this.unknownTokenEventsCount = 0;
      this.knownTokenEventsCount = 0;
    }
  }

  public getLimits(): ResourceLimitsConfig {
    const stored = this.repository.getLimits();
    if (stored) return stored;
    return {
      ...DEFAULT_RESOURCE_LIMITS,
      updatedAt: new Date().toISOString(),
    };
  }

  public updateLimits(input: UpdateResourceLimitsInput): ResourceLimitsConfig {
    const parsed = UpdateResourceLimitsSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid resource limits configuration", {
        details: { issues: parsed.error.issues },
      });
    }
    const current = this.getLimits();
    const next: ResourceLimitsConfig = {
      ...current,
      ...parsed.data,
      updatedAt: new Date().toISOString(),
    };
    return this.repository.saveLimits(next);
  }

  public getActiveConcurrentJobs(): number {
    return this.activeConcurrentJobs;
  }

  public acquireJobSlot(now: Date = new Date()): () => void {
    const snap = this.getSnapshot(now);
    if (!snap.withinAllowedWindow) {
      throw new ResourceLimitError(
        `Autonomous execution blocked outside allowed hours (${snap.limits.allowedStartHour}:00–${snap.limits.allowedEndHour}:59)`,
      );
    }
    if (snap.autoPaused) {
      throw new ResourceLimitError(
        snap.pauseReason ?? "Resource limits exceeded; execution paused",
      );
    }
    if (this.activeConcurrentJobs >= snap.limits.maxConcurrentJobs) {
      throw new ResourceLimitError(
        `Maximum concurrent jobs (${snap.limits.maxConcurrentJobs}) reached`,
      );
    }

    this.activeConcurrentJobs += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.activeConcurrentJobs = Math.max(0, this.activeConcurrentJobs - 1);
      }
    };
  }

  public assertDownloadSizeAllowed(bytes: number): void {
    const limits = this.getLimits();
    if (bytes > limits.maxDownloadBytes) {
      throw new ResourceLimitError(
        `Download size (${bytes} bytes) exceeds configured maxDownloadBytes (${limits.maxDownloadBytes} bytes)`,
      );
    }
  }

  public assertProviderAllowed(params: { providerId: string; isPaidOrCloud: boolean }): void {
    const limits = this.getLimits();
    if (params.isPaidOrCloud && !limits.allowPaidProviders) {
      throw new ResourceLimitError(
        `Paid/cloud provider '${params.providerId}' is blocked by ResourceManager (allowPaidProviders=false). No silent paid fallback permitted.`,
      );
    }
    if (
      limits.allowedProviders.length > 0 &&
      !limits.allowedProviders.includes(params.providerId)
    ) {
      throw new ResourceLimitError(
        `Provider '${params.providerId}' is not in ResourceManager allowedProviders list`,
      );
    }
  }

  public recordUsage(params: {
    jobId?: string | null;
    workId?: string | null;
    providerId?: string | null;
    category: ResourceUsageRecord["category"];
    durationMs: number;
    downloadBytes?: number;
    /** Actual provider-reported tokens; pass null/undefined when provider did not supply token usage (never fabricated). */
    tokensUsed?: number | null;
    /** Actual known cost in USD (0 for local free models); pass null when provider does not supply cost (classified as UNKNOWN). */
    estimatedCostUsd?: number | null;
  }): ResourceUsageRecord {
    this.ensureDayBucket();
    if (params.tokensUsed === null || params.tokensUsed === undefined) {
      if (params.providerId) {
        this.unknownTokenEventsCount += 1;
      }
    } else {
      this.knownTokenEventsCount += 1;
    }
    if (params.estimatedCostUsd === null || params.estimatedCostUsd === undefined) {
      if (params.providerId) {
        this.unknownCostEventsCount += 1;
      }
    } else {
      this.knownCostEventsCount += 1;
    }

    const memMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    const record: ResourceUsageRecord = {
      id: crypto.randomUUID(),
      jobId: params.jobId ?? null,
      workId: params.workId ?? null,
      providerId: params.providerId ?? null,
      category: params.category,
      durationMs: Math.max(0, Math.round(params.durationMs)),
      downloadBytes: Math.max(0, Math.round(params.downloadBytes ?? 0)),
      tokensUsed:
        typeof params.tokensUsed === "number" && Number.isFinite(params.tokensUsed)
          ? Math.max(0, Math.round(params.tokensUsed))
          : 0,
      estimatedCostUsd:
        typeof params.estimatedCostUsd === "number" && Number.isFinite(params.estimatedCostUsd)
          ? Math.max(0, params.estimatedCostUsd)
          : 0,
      cpuPercent: null,
      memoryRssMb: memMb,
      recordedAt: new Date().toISOString(),
    };
    return this.repository.recordUsage(record);
  }

  public getTelemetryCompleteness(now: Date = new Date()): {
    costDataStatus: "KNOWN" | "PARTIAL_UNKNOWN" | "UNKNOWN";
    tokenDataStatus: "KNOWN" | "PARTIAL_UNKNOWN" | "UNKNOWN";
    unknownCostEventsToday: number;
    unknownTokenEventsToday: number;
  } {
    this.ensureDayBucket(now);
    const costDataStatus =
      this.unknownCostEventsCount === 0
        ? "KNOWN"
        : this.knownCostEventsCount > 0
          ? "PARTIAL_UNKNOWN"
          : "UNKNOWN";
    const tokenDataStatus =
      this.unknownTokenEventsCount === 0
        ? "KNOWN"
        : this.knownTokenEventsCount > 0
          ? "PARTIAL_UNKNOWN"
          : "UNKNOWN";
    return {
      costDataStatus,
      tokenDataStatus,
      unknownCostEventsToday: this.unknownCostEventsCount,
      unknownTokenEventsToday: this.unknownTokenEventsCount,
    };
  }

  public getSnapshot(now: Date = new Date()): ResourceUsageSnapshot {
    const limits = this.getLimits();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const summary = this.repository.summarizeSince(startOfDay.toISOString());
    const withinAllowedWindow = isWithinAllowedHours(
      limits.allowedStartHour,
      limits.allowedEndHour,
      now,
    );

    let autoPaused = false;
    let pauseReason: string | null = null;
    if (limits.autoPauseOnLimit && summary.tokensUsed >= limits.maxDailyTokens) {
      autoPaused = true;
      pauseReason = `Daily token budget reached (${summary.tokensUsed}/${limits.maxDailyTokens})`;
    }

    const load = os.loadavg();
    return {
      capturedAt: now.toISOString(),
      cpuLoad1m: Math.round((load[0] ?? 0) * 100) / 100,
      memoryRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      systemFreeMemMb: Math.round(os.freemem() / (1024 * 1024)),
      systemTotalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      activeConcurrentJobs: this.activeConcurrentJobs,
      tokensUsedToday: summary.tokensUsed,
      downloadBytesToday: summary.downloadBytes,
      estimatedCostTodayUsd: summary.estimatedCostUsd,
      limits,
      withinAllowedWindow,
      autoPaused,
      pauseReason,
    };
  }

  public listUsageHistory(limit = 50): ResourceUsageRecord[] {
    return this.repository.listUsage(limit);
  }
}
