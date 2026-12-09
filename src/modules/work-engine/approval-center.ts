import crypto from "node:crypto";
import { ApprovalDeniedError, ValidationError, WorkError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { WorkApprovalRecord, WorkApprovalStatus } from "../../kernel/stage3-types.js";
import type {
  ActorKind,
  ActorPrincipal,
  ApprovalGovernanceRecord,
  GovernanceRiskLevel,
} from "../../kernel/stage6-types.js";
import type {
  ApprovalQueryFilter,
  IApprovalRepository,
  IHandoffRepository,
} from "../../storage/index.js";
import { redactText } from "../security/index.js";

export const DEFAULT_APPROVAL_TTL_MS = 30 * 60 * 1000;

export interface CreateApprovalRequestInput {
  workId: string;
  taskId?: string | null;
  projectId: string;
  operation: string;
  affectedResources?: string[];
  expectedImpact: string;
  reason: string;
  requestedBy: string;
  riskLevel?: GovernanceRiskLevel;
  payloadDigest?: string;
  ttlMs?: number;
  expiresAt?: string;
}

export interface DecideApprovalInput {
  approvalId: string;
  decision: Exclude<WorkApprovalStatus, "PENDING">;
  decidedBy: string;
  /** Optional client-claimed kind — verified against server-side registry to detect spoofing. */
  claimedActorKind?: ActorKind;
  note?: string;
}

export interface RevalidateApprovalInput {
  approvalId: string;
  operation: string;
  affectedResources?: string[];
  expectedImpact: string;
  reason: string;
  payloadDigest?: string;
  consumedBy: string;
}

export interface ActorIdentityLookup {
  getPrincipal(actorId: string): ActorPrincipal | null;
}

export interface ApprovalCenterHooks {
  onTaskApproved?: (workId: string, taskId: string, actor: string) => void;
  onTaskDenied?: (workId: string, taskId: string, actor: string, reason: string) => void;
}

export interface ApprovalCenterOptions {
  repository: IApprovalRepository;
  governanceRepository?: IHandoffRepository;
  actorLookup?: ActorIdentityLookup;
  eventBus?: SynapseEventBus;
  hooks?: ApprovalCenterHooks;
  /** Optional SQLite transaction wrapper ensuring work_approvals + approval_governance stay atomic. */
  runInTransaction?: <T>(fn: () => T) => T;
}

const HIGH_RISK_OPERATION_PATTERNS: readonly RegExp[] = [
  /\bgit\.?push\b|\bpush\b/i,
  /\bgit\.?merge\b|\bmerge\b/i,
  /\bpolicy\b|\bsecurity[_.-]?policy\b/i,
  /\bexpose\b|\btunnel\b|\bbind\b|\bfirewall\b/i,
  /\bcredential\b|\bvault\b|\bsecret\b/i,
  /\bdestructive\b|\bdelete\b|\bdrop\b|\btruncate\b|\breset\s+--hard\b|\brm\s+-rf\b/i,
  /\bpermission\b|\bscope[_.-]?elevat|\bprivilege\b/i,
  /\bapproval[_.-]?(?:mechanism|config|bypass|policy)\b/i,
];

export function classifyApprovalRiskLevel(
  operation: string,
  expectedImpact: string,
  reason: string,
): GovernanceRiskLevel {
  const combined = `${operation} ${expectedImpact} ${reason}`;
  if (
    /\b(?:critical|approval[_.-]?mechanism|credential|vault|drop\s+table|reset\s+--hard)\b/i.test(
      combined,
    )
  ) {
    return "CRITICAL";
  }
  if (HIGH_RISK_OPERATION_PATTERNS.some((re) => re.test(combined))) {
    return "HIGH";
  }
  return "MEDIUM";
}

export function computeApprovalContentDigest(params: {
  workId: string;
  taskId: string | null;
  projectId: string;
  operation: string;
  affectedResources: string[];
  expectedImpact: string;
  reason: string;
  payloadDigest?: string;
}): string {
  const canonical = JSON.stringify({
    workId: params.workId,
    taskId: params.taskId,
    projectId: params.projectId,
    operation: redactText(params.operation),
    affectedResources: params.affectedResources.map((r) => redactText(r)),
    expectedImpact: redactText(params.expectedImpact),
    reason: redactText(params.reason),
    payloadDigest: params.payloadDigest ?? null,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Persistent Approval Center managing human-in-the-loop decisions for works and tasks.
 * Security invariants:
 *  1. An actor or operation can NEVER approve its own approval request.
 *  2. HIGH and CRITICAL operations REQUIRE approval from a server-verified HUMAN principal.
 *  3. Client-claimed actorKind is checked against server-side identity to block spoofing.
 *  4. Approvals expire, bind a SHA-256 content digest against tampering, and are single-use.
 */
export class ApprovalCenter {
  private readonly repository: IApprovalRepository;
  private readonly governanceRepository?: IHandoffRepository;
  private readonly actorLookup?: ActorIdentityLookup;
  private readonly eventBus?: SynapseEventBus;
  private readonly runInTransaction: <T>(fn: () => T) => T;
  private hooks: ApprovalCenterHooks;

  constructor(options: ApprovalCenterOptions) {
    this.repository = options.repository;
    this.governanceRepository = options.governanceRepository;
    this.actorLookup = options.actorLookup;
    this.eventBus = options.eventBus;
    this.runInTransaction = options.runInTransaction ?? ((fn) => fn());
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

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const sanitizedOperation = redactText(input.operation);
    const sanitizedResources = (input.affectedResources ?? []).map((r) => redactText(r));
    const sanitizedImpact = redactText(input.expectedImpact);
    const sanitizedReason = redactText(input.reason);
    const sanitizedRequester = redactText(input.requestedBy);

    const record: WorkApprovalRecord = {
      id: crypto.randomUUID(),
      workId: input.workId,
      taskId: input.taskId ?? null,
      projectId: input.projectId,
      operation: sanitizedOperation,
      affectedResources: sanitizedResources,
      expectedImpact: sanitizedImpact,
      reason: sanitizedReason,
      requestedBy: sanitizedRequester,
      status: "PENDING",
      decidedBy: null,
      decisionNote: null,
      createdAt,
      decidedAt: null,
    };

    const created = this.runInTransaction(() => {
      const createdRow = this.repository.create(record);

      if (this.governanceRepository) {
        const riskLevel =
          input.riskLevel ??
          classifyApprovalRiskLevel(sanitizedOperation, sanitizedImpact, sanitizedReason);
        const requiresHumanOnly = riskLevel === "HIGH" || riskLevel === "CRITICAL";
        const requesterPrincipal = this.actorLookup?.getPrincipal(sanitizedRequester) ?? null;
        const ttlMs = input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
        const expiresAt = input.expiresAt ?? new Date(nowMs + ttlMs).toISOString();

        const governance: ApprovalGovernanceRecord = {
          approvalId: createdRow.id,
          riskLevel,
          requiresHumanOnly,
          requesterActorId: sanitizedRequester,
          requesterActorKind: requesterPrincipal?.actorKind ?? null,
          deciderActorKind: null,
          contentDigest: computeApprovalContentDigest({
            workId: createdRow.workId,
            taskId: createdRow.taskId,
            projectId: createdRow.projectId,
            operation: createdRow.operation,
            affectedResources: createdRow.affectedResources,
            expectedImpact: createdRow.expectedImpact,
            reason: createdRow.reason,
            payloadDigest: input.payloadDigest,
          }),
          nonce: crypto.randomUUID(),
          expiresAt,
          consumedAt: null,
          consumedBy: null,
          revalidatedAt: null,
        };
        this.governanceRepository.createApprovalGovernance(governance);
      }

      return createdRow;
    });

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

  public getGovernance(approvalId: string): ApprovalGovernanceRecord | null {
    return this.governanceRepository?.findApprovalGovernance(approvalId) ?? null;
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

    const governance = this.governanceRepository?.findApprovalGovernance(input.approvalId) ?? null;
    const nowMs = Date.now();

    // Enforce approval expiration
    if (governance && Date.parse(governance.expiresAt) <= nowMs) {
      throw new ApprovalDeniedError(
        `Approval '${input.approvalId}' expired at ${governance.expiresAt} and cannot be decided`,
        { details: { approvalId: input.approvalId, expiresAt: governance.expiresAt } },
      );
    }

    // Server-side principal verification: when ActorRegistry is wired, reject unregistered actors for any decision
    const verifiedPrincipal = this.actorLookup?.getPrincipal(actor) ?? null;
    if (this.actorLookup && !verifiedPrincipal) {
      throw new ApprovalDeniedError(
        `Approval decision denied: actor '${actor}' is not a registered principal in ActorRegistry`,
        { details: { approvalId: input.approvalId, actor } },
      );
    }

    if (verifiedPrincipal) {
      if (verifiedPrincipal.revokedAt) {
        throw new ApprovalDeniedError(
          `Actor '${actor}' has been revoked and cannot decide approvals`,
          { details: { approvalId: input.approvalId, actor } },
        );
      }
      if (verifiedPrincipal.expiresAt && Date.parse(verifiedPrincipal.expiresAt) <= nowMs) {
        throw new ApprovalDeniedError(
          `Actor '${actor}' principal expired at ${verifiedPrincipal.expiresAt}`,
          { details: { approvalId: input.approvalId, actor } },
        );
      }
      // Detect identity spoofing if caller claimed a different actorKind than server registry
      if (input.claimedActorKind && input.claimedActorKind !== verifiedPrincipal.actorKind) {
        throw new ApprovalDeniedError(
          `Identity spoofing denied: actor '${actor}' claimed '${input.claimedActorKind}' but server registry records '${verifiedPrincipal.actorKind}'`,
          {
            details: {
              approvalId: input.approvalId,
              actor,
              claimedActorKind: input.claimedActorKind,
              verifiedActorKind: verifiedPrincipal.actorKind,
            },
          },
        );
      }
    }

    // Human-Only Approval enforcement for HIGH / CRITICAL operations (and agent-to-agent block)
    const requiresHumanOnly =
      governance?.requiresHumanOnly ??
      classifyApprovalRiskLevel(existing.operation, existing.expectedImpact, existing.reason) !==
        "MEDIUM";

    if (input.decision === "APPROVED" && requiresHumanOnly) {
      if (!verifiedPrincipal) {
        throw new ApprovalDeniedError(
          `Human-only approval required: actor '${actor}' is not a server-verified HUMAN principal`,
          { details: { approvalId: input.approvalId, actor, requiresHumanOnly: true } },
        );
      }
      if (verifiedPrincipal.actorKind !== "HUMAN") {
        throw new ApprovalDeniedError(
          `Human-only approval denied: '${actor}' (${verifiedPrincipal.actorKind}) cannot approve HIGH/CRITICAL operation '${existing.operation}'`,
          {
            details: {
              approvalId: input.approvalId,
              actor,
              actorKind: verifiedPrincipal.actorKind,
              operation: existing.operation,
            },
          },
        );
      }
      if (
        !verifiedPrincipal.scopes.includes("approve:high_risk") ||
        !verifiedPrincipal.capabilities.includes("approval.decide.high_risk")
      ) {
        throw new ApprovalDeniedError(
          `Human principal '${actor}' lacks 'approve:high_risk' scope/capability`,
          { details: { approvalId: input.approvalId, actor } },
        );
      }
    }

    const cleanNote = input.note ? redactText(input.note.trim()) : null;
    const resolved = this.runInTransaction(() => {
      const decidedRow = this.repository.decide({
        id: input.approvalId,
        status: input.decision,
        decidedBy: redactText(actor),
        decisionNote: cleanNote,
      });

      if (governance && this.governanceRepository) {
        this.governanceRepository.recordApprovalDeciderKind(
          input.approvalId,
          verifiedPrincipal?.actorKind ?? null,
        );
      }
      return decidedRow;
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
      } catch (hookError) {
        // Only swallow expected state-transition errors (e.g. task already cancelled/completed);
        // rethrow storage/unexpected errors so failed task resumptions never go silent.
        if (!(hookError instanceof WorkError)) {
          throw hookError;
        }
      }
    }

    this.eventBus?.emit("approval:updated", resolved);
    return resolved;
  }

  /**
   * Revalidates an approved request right before execution and atomically consumes it
   * (prevents replay attacks, expired reuse, and post-approval payload tampering).
   */
  public revalidateAndConsume(input: RevalidateApprovalInput): {
    approval: WorkApprovalRecord;
    governance: ApprovalGovernanceRecord;
  } {
    const approval = this.repository.findById(input.approvalId);
    if (!approval) {
      throw new ApprovalDeniedError(`Approval '${input.approvalId}' not found`);
    }
    if (approval.status !== "APPROVED") {
      throw new ApprovalDeniedError(
        `Approval '${input.approvalId}' is not APPROVED (status: ${approval.status})`,
      );
    }
    if (!this.governanceRepository) {
      throw new ApprovalDeniedError(
        `Approval governance repository unavailable to revalidate '${input.approvalId}'`,
      );
    }

    const governance = this.governanceRepository.findApprovalGovernance(input.approvalId);
    if (!governance) {
      throw new ApprovalDeniedError(`Governance record missing for approval '${input.approvalId}'`);
    }

    const nowMs = Date.now();
    if (Date.parse(governance.expiresAt) <= nowMs) {
      throw new ApprovalDeniedError(
        `Approval '${input.approvalId}' has expired (${governance.expiresAt}) and cannot be reused`,
      );
    }

    if (governance.consumedAt) {
      throw new ApprovalDeniedError(
        `Approval replay denied: '${input.approvalId}' was already consumed at ${governance.consumedAt}`,
      );
    }

    if (governance.requiresHumanOnly && governance.deciderActorKind !== "HUMAN") {
      throw new ApprovalDeniedError(
        `Approval '${input.approvalId}' lacks verified HUMAN decider for ${governance.riskLevel} operation`,
      );
    }

    const recomputedDigest = computeApprovalContentDigest({
      workId: approval.workId,
      taskId: approval.taskId,
      projectId: approval.projectId,
      operation: input.operation,
      affectedResources: input.affectedResources ?? [],
      expectedImpact: input.expectedImpact,
      reason: input.reason,
      payloadDigest: input.payloadDigest,
    });

    if (recomputedDigest !== governance.contentDigest) {
      throw new ApprovalDeniedError(
        `Post-approval tampering detected for '${input.approvalId}': execution payload digest does not match approved digest`,
        {
          details: {
            approvalId: input.approvalId,
            expectedDigest: governance.contentDigest,
            actualDigest: recomputedDigest,
          },
        },
      );
    }

    const consumedAt = new Date(nowMs).toISOString();
    const consumed = this.governanceRepository.consumeApprovalGovernance({
      approvalId: input.approvalId,
      consumedBy: redactText(input.consumedBy.trim() || "executor"),
      consumedAt,
    });
    if (!consumed) {
      throw new ApprovalDeniedError(
        `Approval replay/race denied: '${input.approvalId}' was concurrently consumed`,
      );
    }

    const updatedGovernance = this.governanceRepository.findApprovalGovernance(input.approvalId);
    return {
      approval,
      governance: updatedGovernance ?? {
        ...governance,
        consumedAt,
        consumedBy: input.consumedBy,
        revalidatedAt: consumedAt,
      },
    };
  }
}
