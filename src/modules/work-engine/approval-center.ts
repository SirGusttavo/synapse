import crypto from "node:crypto";
import { ValidationError, WorkError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { WorkApprovalRecord, WorkApprovalStatus } from "../../kernel/stage3-types.js";
import type { ApprovalQueryFilter, IApprovalRepository } from "../../storage/index.js";
import { redactText } from "../security/index.js";

export interface CreateApprovalRequestInput {
  workId: string;
  taskId?: string | null;
  projectId: string;
  operation: string;
  affectedResources?: string[];
  expectedImpact: string;
  reason: string;
  requestedBy: string;
}

export interface DecideApprovalInput {
  approvalId: string;
  decision: Exclude<WorkApprovalStatus, "PENDING">;
  decidedBy: string;
  note?: string;
}

export interface ApprovalCenterHooks {
  onTaskApproved?: (workId: string, taskId: string, actor: string) => void;
  onTaskDenied?: (workId: string, taskId: string, actor: string, reason: string) => void;
}

export interface ApprovalCenterOptions {
  repository: IApprovalRepository;
  eventBus?: SynapseEventBus;
  hooks?: ApprovalCenterHooks;
}

/**
 * Persistent Approval Center managing human-in-the-loop decisions for works and tasks.
 * Security invariant: an actor or operation can NEVER approve its own approval request.
 */
export class ApprovalCenter {
  private readonly repository: IApprovalRepository;
  private readonly eventBus?: SynapseEventBus;
  private hooks: ApprovalCenterHooks;

  constructor(options: ApprovalCenterOptions) {
    this.repository = options.repository;
    this.eventBus = options.eventBus;
    this.hooks = options.hooks ?? {};
  }

  public setHooks(hooks: ApprovalCenterHooks): void {
    this.hooks = hooks;
  }

  public requestApproval(input: CreateApprovalRequestInput): WorkApprovalRecord {
    if (input.taskId) {
      const existing = this.repository.findPendingByTask(input.workId, input.taskId);
      if (existing) {
        return existing;
      }
    }

    const record: WorkApprovalRecord = {
      id: crypto.randomUUID(),
      workId: input.workId,
      taskId: input.taskId ?? null,
      projectId: input.projectId,
      operation: redactText(input.operation),
      affectedResources: (input.affectedResources ?? []).map((r) => redactText(r)),
      expectedImpact: redactText(input.expectedImpact),
      reason: redactText(input.reason),
      requestedBy: redactText(input.requestedBy),
      status: "PENDING",
      decidedBy: null,
      decisionNote: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };

    const created = this.repository.create(record);
    this.eventBus?.emit("approval:updated", created);
    this.eventBus?.emit("execution:progress", {
      timestamp: created.createdAt,
      kind: "APPROVAL_REQUIRED",
      projectId: created.projectId,
      workId: created.workId,
      taskId: created.taskId,
      status: "WAITING_APPROVAL",
      toolName: created.operation,
      elapsedMs: null,
      summary: `Approval required: ${created.reason}`,
      requiresApproval: true,
      error: null,
    });
    return created;
  }

  public listApprovals(filter?: ApprovalQueryFilter): WorkApprovalRecord[] {
    return this.repository.list(filter);
  }

  public listPending(projectId?: string): WorkApprovalRecord[] {
    return this.repository.list({ projectId, status: "PENDING" });
  }

  public getById(id: string): WorkApprovalRecord | null {
    return this.repository.findById(id);
  }

  public decide(input: DecideApprovalInput): WorkApprovalRecord {
    const actor = input.decidedBy.trim();
    if (!actor) {
      throw new ValidationError("decidedBy actor is required to resolve an approval request");
    }

    const existing = this.repository.findById(input.approvalId);
    if (!existing) {
      throw new WorkError(`Approval '${input.approvalId}' not found`, {
        details: { approvalId: input.approvalId },
      });
    }

    // Explicit guard against self-approval (also enforced at repository level)
    if (existing.requestedBy.trim().toLowerCase() === actor.toLowerCase()) {
      throw new WorkError(
        `Self-approval denied: '${actor}' cannot approve or decide a request initiated by '${existing.requestedBy}'`,
        { details: { approvalId: input.approvalId, actor } },
      );
    }

    const cleanNote = input.note ? redactText(input.note.trim()) : null;
    const resolved = this.repository.decide({
      id: input.approvalId,
      status: input.decision,
      decidedBy: redactText(actor),
      decisionNote: cleanNote,
    });

    if (resolved.taskId) {
      try {
        if (resolved.status === "APPROVED") {
          this.hooks.onTaskApproved?.(
            resolved.workId,
            resolved.taskId,
            resolved.decidedBy ?? actor,
          );
        } else {
          this.hooks.onTaskDenied?.(
            resolved.workId,
            resolved.taskId,
            resolved.decidedBy ?? actor,
            cleanNote ?? "Approval denied via Approval Center",
          );
        }
      } catch {
        // Task may have already transitioned (e.g. cancelled); keep approval record authoritative
      }
    }

    this.eventBus?.emit("approval:updated", resolved);
    return resolved;
  }
}
