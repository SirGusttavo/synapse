import type { SynapseConfig } from "../../config/schema.js";
import { PolicyDeniedError } from "../../kernel/errors.js";
import type { ApprovalStatus, OperationRequest, PermissionLevel } from "../../kernel/types.js";
import {
  findMatchingDeniedPathRule,
  mergePolicyDocuments,
  mostRestrictivePermission,
  PERMISSION_SEVERITY,
  type PolicyDocument,
} from "./policy-config.js";
import {
  createDefaultOperationPolicyRegistry,
  type OperationClassification,
  type OperationPolicyClassifier,
  type OperationPolicyRegistry,
} from "./policy-registry.js";
import { redactValue } from "./redactor.js";
import {
  type ApprovalRequest,
  type ApprovalResponse,
  AUTHORIZED_OPERATION_BRAND,
  type AuthorizedOperation,
  computeAuthorizationDigest,
  type IApprovalHandler,
  type IPolicyEngine,
  isAuthorizedOperation,
  type PolicyEvaluationResult,
  type RevalidationResult,
} from "./types.js";
import { assertWorkingDirectoryAllowed } from "./workspace-guard.js";

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    if (nested !== null && typeof nested === "object" && !Object.isFrozen(nested)) {
      deepFreeze(nested);
    }
  }
  return value;
}

function snapshotRequest(request: OperationRequest): Readonly<OperationRequest> {
  return deepFreeze(structuredClone(request));
}

const DEFAULT_MUTATION_REGISTRY = createDefaultOperationPolicyRegistry();

export function isMutatingOperation(request: Readonly<OperationRequest>): boolean {
  return DEFAULT_MUTATION_REGISTRY.isMutating(request);
}

/**
 * Default fail-closed approval handler used when no interactive operator is attached.
 */
export class NonInteractiveApprovalHandler implements IApprovalHandler {
  public async requestApproval(
    _request: ApprovalRequest,
    _signal?: AbortSignal,
  ): Promise<ApprovalResponse> {
    return {
      approved: false,
      approvedBy: null,
      reason: "Approval required but no interactive approval handler is available (fail-closed)",
    };
  }
}

export interface PolicyEngineOptions {
  workspaceDir: string;
  securityConfig: SynapseConfig["security"];
  approvalHandler?: IApprovalHandler;
  /**
   * Optional custom `OperationPolicyRegistry`. Defaults to the built-in registry
   * containing `shell`, `file`, and `git` classifiers.
   */
  registry?: OperationPolicyRegistry;
  /**
   * Optional global policy document (e.g., user-level defaults).
   * Combined with `projectPolicy` via most-restrictive precedence.
   */
  globalPolicy?: PolicyDocument | null;
  /**
   * Optional workspace policy document (e.g., `.synapse/policy.jsonc`).
   * May only tighten restrictions; can never weaken kernel/base decisions.
   */
  projectPolicy?: PolicyDocument | null;
}

export class PolicyEngine implements IPolicyEngine {
  private readonly workspaceDir: string;
  private readonly securityConfig: SynapseConfig["security"];
  private readonly approvalHandler: IApprovalHandler;
  private readonly registry: OperationPolicyRegistry;
  private readonly effectivePolicy: PolicyDocument | null;

  constructor(options: PolicyEngineOptions) {
    this.workspaceDir = options.workspaceDir;
    this.securityConfig = options.securityConfig;
    this.approvalHandler = options.approvalHandler ?? new NonInteractiveApprovalHandler();
    this.registry = options.registry ?? createDefaultOperationPolicyRegistry();
    this.effectivePolicy = mergePolicyDocuments(options.globalPolicy, options.projectPolicy);
  }

  public registerClassifier(classifier: OperationPolicyClassifier): void {
    this.registry.register(classifier);
  }

  public getEffectivePolicy(): PolicyDocument | null {
    return this.effectivePolicy;
  }

  /**
   * Synchronous non-interactive policy classification (workspace boundary + registry + .synapse/policy.jsonc overlay).
   * Used by non-interactive surfaces (e.g. MCP STDIO) to enforce central PolicyEngine rules without duplicating logic.
   */
  public evaluate(request: OperationRequest): {
    level: PermissionLevel;
    reasons: string[];
    detectedRisks: string[];
  } {
    const frozenRequest = snapshotRequest(request);
    let canonicalWorkingDirectory: string;
    let insideWorkspace: boolean;
    try {
      const validation = assertWorkingDirectoryAllowed(
        this.workspaceDir,
        frozenRequest.workingDirectory,
        this.securityConfig.allowOutsideWorkspace,
      );
      canonicalWorkingDirectory = validation.canonicalPath;
      insideWorkspace = validation.insideWorkspace;
    } catch (error) {
      const reason =
        error instanceof PolicyDeniedError
          ? error.message
          : "Working directory failed workspace boundary validation";
      return {
        level: "DENIED",
        reasons: [reason],
        detectedRisks: ["workspace_escape"],
      };
    }

    const classification = this.classifyOperation(
      frozenRequest,
      canonicalWorkingDirectory,
      insideWorkspace,
    );
    return {
      level: classification.level,
      reasons: classification.reasons,
      detectedRisks: classification.detectedRisks,
    };
  }

  public async evaluateAndAuthorize(
    taskId: string,
    request: OperationRequest,
    hooks?: { onAwaitingApproval?: (req: ApprovalRequest) => void; signal?: AbortSignal },
  ): Promise<PolicyEvaluationResult> {
    const frozenRequest = snapshotRequest(request);

    let canonicalWorkingDirectory: string;
    let insideWorkspace: boolean;
    try {
      const validation = assertWorkingDirectoryAllowed(
        this.workspaceDir,
        frozenRequest.workingDirectory,
        this.securityConfig.allowOutsideWorkspace,
      );
      canonicalWorkingDirectory = validation.canonicalPath;
      insideWorkspace = validation.insideWorkspace;
    } catch (error) {
      const reason =
        error instanceof PolicyDeniedError
          ? error.message
          : "Working directory failed workspace boundary validation";
      return {
        allowed: false,
        policyLevel: "DENIED",
        policyDecision: "DENIED",
        approvalStatus: "not_required",
        approvedBy: null,
        reasons: [reason],
        detectedRisks: ["workspace_escape"],
      };
    }

    const classification = this.classifyOperation(
      frozenRequest,
      canonicalWorkingDirectory,
      insideWorkspace,
    );

    if (classification.level === "DENIED") {
      return {
        allowed: false,
        policyLevel: "DENIED",
        policyDecision: "DENIED",
        approvalStatus: "not_required",
        approvedBy: null,
        reasons: classification.reasons,
        detectedRisks: classification.detectedRisks,
      };
    }

    const mutating = this.registry.isMutating(frozenRequest);
    const inputDigest = computeAuthorizationDigest({
      taskId,
      toolName: frozenRequest.toolName,
      category: frozenRequest.category,
      canonicalWorkingDirectory,
      input: frozenRequest.input,
    });

    if (classification.level === "AUTO") {
      const authorized: AuthorizedOperation = deepFreeze({
        [AUTHORIZED_OPERATION_BRAND]: true,
        taskId,
        request: frozenRequest,
        canonicalWorkingDirectory,
        policyLevel: "AUTO",
        policyDecision: "AUTO",
        approvalStatus: "not_required",
        approvedBy: null,
        reasons: [...classification.reasons],
        mutating,
        inputDigest,
      });
      return { allowed: true, authorized };
    }

    if (hooks?.signal?.aborted) {
      return {
        allowed: false,
        policyLevel: classification.level,
        policyDecision: "DENIED",
        approvalStatus: "denied",
        approvedBy: null,
        reasons: [...classification.reasons, "Operation cancelled before approval"],
        detectedRisks: classification.detectedRisks,
      };
    }

    const approvalRequest: ApprovalRequest = {
      taskId,
      actor: frozenRequest.actor,
      toolName: frozenRequest.toolName,
      category: frozenRequest.category,
      workingDirectory: canonicalWorkingDirectory,
      sanitizedInput: redactValue(frozenRequest.input) as Record<string, unknown>,
      permissionLevel: classification.level,
      reasons: classification.reasons,
      detectedRisks: classification.detectedRisks,
    };

    hooks?.onAwaitingApproval?.(approvalRequest);

    const response = await this.approvalHandler.requestApproval(approvalRequest, hooks?.signal);
    const approvalStatus: ApprovalStatus = response.approved
      ? "approved"
      : response.timedOut
        ? "timed_out"
        : "denied";

    if (!response.approved || hooks?.signal?.aborted) {
      const denialReasons = hooks?.signal?.aborted
        ? [...classification.reasons, "Operation cancelled during approval"]
        : response.reason
          ? [...classification.reasons, response.reason]
          : [...classification.reasons, "Operation denied by operator"];
      return {
        allowed: false,
        policyLevel: classification.level,
        policyDecision: "DENIED",
        approvalStatus: hooks?.signal?.aborted ? "denied" : approvalStatus,
        approvedBy: response.approvedBy,
        reasons: denialReasons,
        detectedRisks: classification.detectedRisks,
      };
    }

    const authorized: AuthorizedOperation = deepFreeze({
      [AUTHORIZED_OPERATION_BRAND]: true,
      taskId,
      request: frozenRequest,
      canonicalWorkingDirectory,
      policyLevel: classification.level,
      policyDecision: classification.level,
      approvalStatus: "approved",
      approvedBy: response.approvedBy ?? "human-operator",
      reasons: [...classification.reasons],
      mutating,
      inputDigest,
    });

    return { allowed: true, authorized };
  }

  /**
   * Re-validates an already-minted authorization immediately prior to executing
   * a mutating operation (after acquiring WorkspaceLock) to defeat TOCTOU / symlink swaps.
   */
  public revalidateAuthorized(authorized: AuthorizedOperation): RevalidationResult {
    if (!isAuthorizedOperation(authorized)) {
      return {
        valid: false,
        reasons: ["Authorization object is missing valid PolicyEngine brand"],
        detectedRisks: ["forged_authorization"],
      };
    }

    const expectedDigest = computeAuthorizationDigest({
      taskId: authorized.taskId,
      toolName: authorized.request.toolName,
      category: authorized.request.category,
      canonicalWorkingDirectory: authorized.canonicalWorkingDirectory,
      input: authorized.request.input,
    });
    if (expectedDigest !== authorized.inputDigest) {
      return {
        valid: false,
        reasons: ["Authorization parameter digest mismatch (possible tampering)"],
        detectedRisks: ["authorization_tampering"],
      };
    }

    let canonicalNow: string;
    let insideWorkspace: boolean;
    try {
      const validation = assertWorkingDirectoryAllowed(
        this.workspaceDir,
        authorized.request.workingDirectory,
        this.securityConfig.allowOutsideWorkspace,
      );
      canonicalNow = validation.canonicalPath;
      insideWorkspace = validation.insideWorkspace;
    } catch (error) {
      const reason =
        error instanceof PolicyDeniedError
          ? error.message
          : "Working directory no longer passes workspace boundary validation";
      return {
        valid: false,
        reasons: [reason],
        detectedRisks: ["workspace_escape_toctou"],
      };
    }

    const normA = process.platform === "win32" ? canonicalNow.toLowerCase() : canonicalNow;
    const normB =
      process.platform === "win32"
        ? authorized.canonicalWorkingDirectory.toLowerCase()
        : authorized.canonicalWorkingDirectory;

    if (normA !== normB) {
      return {
        valid: false,
        reasons: [
          `Working directory canonical target changed between authorization and execution (${authorized.canonicalWorkingDirectory} -> ${canonicalNow})`,
        ],
        detectedRisks: ["workspace_symlink_toctou"],
      };
    }

    const recheck = this.classifyOperation(authorized.request, canonicalNow, insideWorkspace);
    if (recheck.level === "DENIED") {
      return {
        valid: false,
        reasons: recheck.reasons,
        detectedRisks: recheck.detectedRisks,
      };
    }

    // If an AUTO or CONDITIONAL authorization escalated to a higher risk level (e.g., via symlink swap), reject!
    if (authorized.policyLevel === "AUTO" && recheck.level !== "AUTO") {
      return {
        valid: false,
        reasons: [
          "Operation risk level escalated since initial AUTO authorization",
          ...recheck.reasons,
        ],
        detectedRisks: [...recheck.detectedRisks, "policy_escalation_toctou"],
      };
    }
    if (authorized.policyLevel === "CONDITIONAL" && recheck.level === "HUMAN_APPROVAL") {
      return {
        valid: false,
        reasons: [
          "Operation risk level escalated from CONDITIONAL to HUMAN_APPROVAL before execution",
          ...recheck.reasons,
        ],
        detectedRisks: [...recheck.detectedRisks, "policy_escalation_toctou"],
      };
    }

    return { valid: true };
  }

  protected classifyOperation(
    request: Readonly<OperationRequest>,
    canonicalWorkingDirectory: string,
    insideWorkspace: boolean,
  ): OperationClassification {
    const base = this.registry.classify(request, {
      workspaceDir: this.workspaceDir,
      canonicalWorkingDirectory,
      insideWorkspace,
      securityConfig: this.securityConfig,
    });

    // Kernel hard-denies are absolute and can never be weakened by any policy file
    if (base.level === "DENIED") {
      return base;
    }

    let level: PermissionLevel = base.level;
    const reasons = [...base.reasons];
    const detectedRisks = [...base.detectedRisks];

    // Operations outside workspace (when explicitly enabled by config) can never run as AUTO
    if (!insideWorkspace) {
      level = mostRestrictivePermission(level, "HUMAN_APPROVAL");
      reasons.push("Operation targets directory outside workspace");
      detectedRisks.push("outside_workspace");
    }

    if (this.effectivePolicy) {
      const overlaid = this.applyPolicyOverlay(
        request,
        canonicalWorkingDirectory,
        { level, reasons, detectedRisks, targetPaths: base.targetPaths },
        this.effectivePolicy,
      );
      return overlaid;
    }

    return { level, reasons, detectedRisks, targetPaths: base.targetPaths };
  }

  /**
   * Applies validated policy overlays (`globalPolicy` + `.synapse/policy.jsonc`) strictly
   * monotonically: rules may tighten restrictions (`AUTO -> CONDITIONAL -> HUMAN_APPROVAL -> DENIED`),
   * NEVER weaken a base/kernel decision.
   */
  private applyPolicyOverlay(
    request: Readonly<OperationRequest>,
    canonicalWorkingDirectory: string,
    current: OperationClassification,
    policy: PolicyDocument,
  ): OperationClassification {
    let level = current.level;
    const reasons = [...current.reasons];
    const detectedRisks = [...current.detectedRisks];

    if (policy.deniedOperations.includes(request.toolName)) {
      return {
        level: "DENIED",
        reasons: [...reasons, `Operation '${request.toolName}' is denied by workspace policy`],
        detectedRisks: [...detectedRisks, "policy_denied_operation"],
        targetPaths: current.targetPaths,
      };
    }

    if (current.targetPaths && policy.deniedPaths.length > 0) {
      for (const candidatePath of current.targetPaths) {
        const matchedRule = findMatchingDeniedPathRule(
          this.workspaceDir,
          canonicalWorkingDirectory,
          candidatePath,
          policy.deniedPaths,
        );
        if (matchedRule !== null) {
          return {
            level: "DENIED",
            reasons: [
              ...reasons,
              `Path '${candidatePath}' is blocked by workspace policy rule '${matchedRule}'`,
            ],
            detectedRisks: [...detectedRisks, "policy_denied_path"],
            targetPaths: current.targetPaths,
          };
        }
      }
    }

    if (policy.requireHumanApprovalFor.includes(request.toolName)) {
      const tightened = mostRestrictivePermission(level, "HUMAN_APPROVAL");
      if (PERMISSION_SEVERITY[tightened] > PERMISSION_SEVERITY[level]) {
        level = tightened;
        reasons.push(`Workspace policy requires human approval for '${request.toolName}'`);
        detectedRisks.push("policy_human_approval");
      }
    }

    const categoryRule = policy.categories[request.category];
    if (categoryRule) {
      const tightened = mostRestrictivePermission(level, categoryRule);
      if (PERMISSION_SEVERITY[tightened] > PERMISSION_SEVERITY[level]) {
        level = tightened;
        reasons.push(
          `Workspace policy tightened category '${request.category}' to ${categoryRule}`,
        );
        detectedRisks.push("policy_category_override");
      }
    }

    const opRule = policy.operations[request.toolName];
    if (opRule) {
      const tightened = mostRestrictivePermission(level, opRule);
      if (PERMISSION_SEVERITY[tightened] > PERMISSION_SEVERITY[level]) {
        level = tightened;
        reasons.push(`Workspace policy tightened operation '${request.toolName}' to ${opRule}`);
        detectedRisks.push("policy_operation_override");
      }
    }

    return {
      level,
      reasons,
      detectedRisks,
      targetPaths: current.targetPaths,
    };
  }
}
