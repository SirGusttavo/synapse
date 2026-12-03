import crypto from "node:crypto";
import { z } from "zod";
import { ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  NotificationKind,
  NotificationPreferences,
  NotificationPriority,
  NotificationRecord,
} from "../../kernel/stage4-types.js";
import type { SqliteNotificationRepository } from "../../storage/index.js";
import { redactText } from "../security/index.js";

const PRIORITY_RANK: Record<NotificationPriority, number> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

export const UpdateNotificationPrefsSchema = z
  .object({
    minPriority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
    mutedKinds: z
      .array(
        z.enum([
          "NEW_MATERIAL",
          "WORK_COMPLETED",
          "EXECUTION_FAILED",
          "PROVIDER_UNAVAILABLE",
          "APPROVAL_REQUIRED",
          "DAILY_BRIEFING",
          "STUDY_PLAN_UPDATED",
          "RESOURCE_LIMIT",
        ]),
      )
      .optional(),
    externalOptIn: z.boolean().optional(),
  })
  .strict();

export class NotificationCenter {
  constructor(
    private readonly repository: SqliteNotificationRepository,
    private readonly eventBus?: SynapseEventBus,
  ) {}

  public getPreferences(): NotificationPreferences {
    return (
      this.repository.getPreferences() ?? {
        minPriority: "LOW",
        mutedKinds: [],
        externalOptIn: false,
        updatedAt: new Date().toISOString(),
      }
    );
  }

  public updatePreferences(
    input: z.input<typeof UpdateNotificationPrefsSchema>,
  ): NotificationPreferences {
    const parsed = UpdateNotificationPrefsSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid notification preferences", {
        details: { issues: parsed.error.issues },
      });
    }
    const current = this.getPreferences();
    return this.repository.savePreferences({
      ...current,
      ...parsed.data,
      updatedAt: new Date().toISOString(),
    });
  }

  public notify(params: {
    kind: NotificationKind;
    priority: NotificationPriority;
    title: string;
    message: string;
    entityType?: string | null;
    entityId?: string | null;
    sourceUrl?: string | null;
  }): NotificationRecord | null {
    const prefs = this.getPreferences();
    if (prefs.mutedKinds.includes(params.kind)) {
      return null;
    }
    if (PRIORITY_RANK[params.priority] < PRIORITY_RANK[prefs.minPriority]) {
      return null;
    }

    const record: NotificationRecord = {
      id: crypto.randomUUID(),
      kind: params.kind,
      priority: params.priority,
      title: redactText(params.title),
      message: redactText(params.message),
      entityType: params.entityType ?? null,
      entityId: params.entityId ?? null,
      sourceUrl: params.sourceUrl ?? null,
      read: false,
      dismissed: false,
      createdAt: new Date().toISOString(),
    };
    const saved = this.repository.create(record);
    this.eventBus?.emit("notification:created", saved);
    return saved;
  }

  public list(filter?: {
    unreadOnly?: boolean;
    includeDismissed?: boolean;
    limit?: number;
  }): NotificationRecord[] {
    return this.repository.list(filter);
  }

  public markRead(id: string): boolean {
    return this.repository.markRead(id);
  }

  public dismiss(id: string): boolean {
    return this.repository.dismiss(id);
  }
}
