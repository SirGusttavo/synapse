import { PolicyDeniedError } from "../../kernel/errors.js";
import type { AutonomyMode, ScheduleRecord } from "../../kernel/stage4-types.js";

export type AutonomousActionCategory =
  | "OBSERVE_RESEARCH"
  | "GENERATE_INTERNAL_REPORT"
  | "PREPARE_STUDY_OR_PLAN"
  | "EXECUTE_WORKSPACE_MUTATION";

export interface AutonomyEvaluation {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

/**
 * Enforces Stage 4 Autonomy Modes (OBSERVE / PREPARE / EXECUTE).
 * Autonomy can NEVER weaken PolicyEngine, WorkspaceGuard, or ApprovalCenter guarantees —
 * it only adds stricter operational guardrails for unattended background operations.
 */
export class AutonomyGovernance {
  public evaluate(
    mode: AutonomyMode,
    action: AutonomousActionCategory,
    approvalPolicy: ScheduleRecord["approvalPolicy"] = "APPROVE_ON_MUTATION",
  ): AutonomyEvaluation {
    if (approvalPolicy === "ALWAYS_APPROVE") {
      return {
        allowed: true,
        requiresApproval: true,
        reason: "Schedule approvalPolicy is ALWAYS_APPROVE; explicit human confirmation required.",
      };
    }

    if (action === "OBSERVE_RESEARCH" || action === "GENERATE_INTERNAL_REPORT") {
      return {
        allowed: true,
        requiresApproval: false,
        reason: `Read-only/internal action '${action}' is allowed in ${mode} mode.`,
      };
    }

    if (action === "PREPARE_STUDY_OR_PLAN") {
      if (mode === "OBSERVE") {
        // Internal study notes and briefings are allowed; mutating drafts wait in OBSERVE
        return {
          allowed: true,
          requiresApproval: false,
          reason:
            "Internal learning and report preparation allowed in OBSERVE without external side effects.",
        };
      }
      return {
        allowed: true,
        requiresApproval: false,
        reason: `Preparation action '${action}' is allowed in ${mode} mode.`,
      };
    }

    // EXECUTE_WORKSPACE_MUTATION
    if (mode === "OBSERVE") {
      return {
        allowed: false,
        requiresApproval: true,
        reason: "Workspace mutations are forbidden in OBSERVE autonomy mode.",
      };
    }
    if (mode === "PREPARE") {
      return {
        allowed: true,
        requiresApproval: true,
        reason: "PREPARE mode prepares work plans but requires human approval before side effects.",
      };
    }
    // EXECUTE mode still honors PolicyEngine + ApprovalCenter for mutating/destructive operations
    return {
      allowed: true,
      requiresApproval: approvalPolicy === "APPROVE_ON_MUTATION",
      reason:
        "EXECUTE mode delegates mutation authorization to WorkEngine, PolicyEngine, and ApprovalCenter.",
    };
  }

  public assertAllowed(
    mode: AutonomyMode,
    action: AutonomousActionCategory,
    approvalPolicy?: ScheduleRecord["approvalPolicy"],
  ): AutonomyEvaluation {
    const decision = this.evaluate(mode, action, approvalPolicy);
    if (!decision.allowed) {
      throw new PolicyDeniedError(decision.reason, {
        details: { mode, action },
      });
    }
    return decision;
  }
}
