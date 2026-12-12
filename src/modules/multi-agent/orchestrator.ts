import crypto from "node:crypto";
import { z } from "zod";
import {
  ApprovalDeniedError,
  IdentityError,
  PolicyDeniedError,
  ResourceLimitError,
  ValidationError,
} from "../../kernel/errors.js";
import type {
  AgentRole,
  ExecutionBudgetConfig,
  ModelTaskProfile,
  OrchestrationCheckpointRecord,
  OrchestrationRunRecord,
  OrchestrationStrategyKind,
  OrchestrationTaskNode,
  SynapseEventBus,
  TaskComplexityLevel,
} from "../../kernel/index.js";
import type { SqliteStage7Repository } from "../../storage/index.js";
import type { AuditService } from "../audit/index.js";
import type { AutonomyGovernance } from "../autonomy/index.js";
import type { ActorRegistry, HandoffLedgerService } from "../handoff-ledger/index.js";
import type { IProjectRegistry } from "../project-registry/index.js";
import { redactText, scanForPromptInjection } from "../security/index.js";
import type { ApprovalCenter, WorkEngine } from "../work-engine/index.js";
import type { WorkOrderOrchestrator } from "../work-order-orchestrator/index.js";
import type { GovernedAgentRuntime } from "./agent-executor.js";
import type { AgentRegistry } from "./agent-registry.js";

const MUTATING_OBJECTIVE_PATTERN =
  /\b(modif(y|icar)|edit(ar)?|writ(e|ing)|escrev(er)?|delet(e|ar)|remov(e|er)|apag(ar)?|push|merge|deploy|publish|refactor|refator(ar)?|implement(ar)?|creat(e|ing)\s+file|alter(ar)?)\b/i;

const COMPLEX_OBJECTIVE_PATTERN =
  /\b(arquitetura|architecture|proposta|proposal|evolu[cç][aã]o|evolution|audit|auditoria|migra[cç][aã]o|migration|refactor|security|seguran[cç]a|multi[- ]?agent|system|sistema|compare|comparar|deep)\b/i;

export const CustomOrchestrationNodeSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/),
    title: z.string().trim().min(2).max(160),
    objective: z.string().trim().min(4).max(4_000),
    role: z.enum(["ARCHITECT", "DEVELOPER", "RESEARCHER", "ANALYST", "REVIEWER", "COORDINATOR"]),
    agentId: z.string().trim().min(2).max(64).optional(),
    dependsOn: z.array(z.string().trim().min(1)).max(16).optional().default([]),
    parallelGroup: z.string().trim().min(1).max(64).optional(),
    profile: z
      .enum([
        "CLASSIFICATION",
        "STRUCTURED_EXTRACTION",
        "SUMMARIZATION",
        "COMPLEX_PLANNING",
        "CODE_ANALYSIS",
        "EXERCISE_GENERATION",
        "DEEP_RESEARCH",
        "EMBEDDINGS",
      ])
      .optional(),
    requiresHumanApproval: z.boolean().optional().default(false),
    hasSideEffects: z.boolean().optional().default(false),
    maxRetries: z.number().int().min(0).max(3).optional().default(1),
  })
  .strict();

export const StartOrchestrationInputSchema = z
  .object({
    projectId: z.string().trim().min(1),
    objective: z.string().trim().min(5).max(8_000),
    workOrderId: z.string().trim().min(1).optional(),
    strategy: z
      .enum(["SEQUENTIAL", "PARALLEL", "HIERARCHICAL", "REVIEW_BASED", "CONSENSUS"])
      .optional(),
    autonomyLevel: z
      .enum(["OBSERVE", "ASSIST", "SUPERVISED", "AUTONOMOUS"])
      .optional()
      .default("SUPERVISED"),
    routingMode: z
      .enum([
        "AUTO",
        "PREFERRED_PROVIDER",
        "PREFERRED_MODEL",
        "LOCAL_FIRST",
        "COST_OPTIMIZED",
        "QUALITY_OPTIMIZED",
        "LOW_LATENCY",
        "PRIVACY_FIRST",
        "MANUAL",
      ])
      .optional()
      .default("AUTO"),
    preferredProviderId: z.string().trim().min(1).max(64).optional(),
    preferredModelId: z.string().trim().min(1).max(120).optional(),
    manualProviderId: z.string().trim().min(1).max(64).optional(),
    manualModelId: z.string().trim().min(1).max(120).optional(),
    maxAgents: z.number().int().min(1).max(12).optional().default(6),
    maxHandoffDepth: z.number().int().min(1).max(10).optional().default(5),
    maxConcurrentAgents: z.number().int().min(1).max(6).optional().default(3),
    continueOnPartialFailure: z.boolean().optional().default(false),
    budget: z
      .object({
        maxTokensPerExecution: z.number().int().min(256).max(500_000).optional(),
        maxCostUsdPerExecution: z.number().min(0).max(100).optional(),
        maxProviderRequestsPerMinute: z.number().int().min(1).max(600).optional(),
        maxConcurrentAiCalls: z.number().int().min(1).max(16).optional(),
      })
      .strict()
      .optional(),
    customNodes: z.array(CustomOrchestrationNodeSchema).min(1).max(12).optional(),
  })
  .strict();

export type StartOrchestrationInput = z.input<typeof StartOrchestrationInputSchema>;

export interface MultiAgentOrchestratorOptions {
  agentRegistry: AgentRegistry;
  agentRuntime: GovernedAgentRuntime;
  actorRegistry: ActorRegistry;
  handoffLedger: HandoffLedgerService;
  projectRegistry: IProjectRegistry;
  workEngine: WorkEngine;
  approvalCenter: ApprovalCenter;
  workOrderOrchestrator?: WorkOrderOrchestrator;
  autonomyGovernance?: AutonomyGovernance;
  repository?: SqliteStage7Repository;
  auditService?: AuditService;
  eventBus?: SynapseEventBus;
  /** Maximum node failures before circuit breaker aborts the run. Default: 4. */
  circuitBreakerMaxFailures?: number;
}

function validateDagAndDepth(
  nodes: readonly OrchestrationTaskNode[],
  maxAgents: number,
  maxHandoffDepth: number,
): number {
  const byKey = new Map<string, OrchestrationTaskNode>();
  const distinctAgents = new Set<string>();

  for (const node of nodes) {
    if (byKey.has(node.key)) {
      throw new ValidationError(`Duplicate orchestration task node key '${node.key}'`);
    }
    byKey.set(node.key, node);
    distinctAgents.add(node.assignedAgentId);
  }

  if (distinctAgents.size > maxAgents) {
    throw new PolicyDeniedError(
      `Orchestration requires ${distinctAgents.size} distinct agents, exceeding maxAgents=${maxAgents}`,
      { details: { agentCount: distinctAgents.size, maxAgents } },
    );
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!byKey.has(dep)) {
        throw new ValidationError(
          `Orchestration task '${node.key}' depends on unknown task '${dep}'`,
        );
      }
      if (dep === node.key) {
        throw new ValidationError(`Orchestration task '${node.key}' cannot depend on itself`);
      }
    }
  }

  // DFS cycle detection + longest handoff chain depth calculation
  const visiting = new Set<string>();
  const depthMemo = new Map<string, number>();

  const computeDepth = (key: string): number => {
    const cached = depthMemo.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) {
      throw new ValidationError(
        `Delegation cycle detected in orchestration DAG involving task '${key}'`,
      );
    }
    visiting.add(key);
    const node = byKey.get(key) as OrchestrationTaskNode;
    let maxDepDepth = 0;
    for (const dep of node.dependsOn) {
      maxDepDepth = Math.max(maxDepDepth, computeDepth(dep) + 1);
    }
    visiting.delete(key);
    depthMemo.set(key, maxDepDepth);
    return maxDepDepth;
  };

  let overallMaxDepth = 0;
  for (const node of nodes) {
    overallMaxDepth = Math.max(overallMaxDepth, computeDepth(node.key));
  }

  if (overallMaxDepth > maxHandoffDepth) {
    throw new PolicyDeniedError(
      `Orchestration delegation depth (${overallMaxDepth}) exceeds maxHandoffDepth=${maxHandoffDepth}`,
      { details: { depth: overallMaxDepth, maxHandoffDepth } },
    );
  }

  return overallMaxDepth;
}

function classifyObjective(objective: string): {
  complexity: TaskComplexityLevel;
  hasMutatingIntent: boolean;
  recommendedStrategy: OrchestrationStrategyKind;
} {
  const hasMutatingIntent = MUTATING_OBJECTIVE_PATTERN.test(objective);
  const isComplex = COMPLEX_OBJECTIVE_PATTERN.test(objective) || objective.length > 100;
  if (isComplex) {
    return {
      complexity: "HIGH",
      hasMutatingIntent,
      recommendedStrategy: "HIERARCHICAL",
    };
  }
  if (hasMutatingIntent) {
    return {
      complexity: "MEDIUM",
      hasMutatingIntent: true,
      recommendedStrategy: "REVIEW_BASED",
    };
  }
  return {
    complexity: "LOW",
    hasMutatingIntent: false,
    recommendedStrategy: "REVIEW_BASED",
  };
}

function defaultProfileForRole(role: AgentRole): ModelTaskProfile {
  switch (role) {
    case "ARCHITECT":
    case "COORDINATOR":
      return "COMPLEX_PLANNING";
    case "RESEARCHER":
      return "DEEP_RESEARCH";
    case "ANALYST":
      return "SUMMARIZATION";
    case "DEVELOPER":
    case "REVIEWER":
      return "CODE_ANALYSIS";
  }
}

/**
 * Operational Multi-Agent Orchestrator coordinating specialized SYNAPSE agents
 * across SEQUENTIAL, PARALLEL, HIERARCHICAL, REVIEW_BASED, and CONSENSUS DAGs,
 * fully integrated with WorkOrder/HandoffLedger, WorkEngine, ApprovalCenter,
 * ActorRegistry, AiExecutionEngine, checkpoints, and independent ReviewVerdicts.
 */
export class MultiAgentOrchestrator {
  private readonly agentRegistry: AgentRegistry;
  private readonly agentRuntime: GovernedAgentRuntime;
  private readonly actorRegistry: ActorRegistry;
  private readonly handoffLedger: HandoffLedgerService;
  private readonly projectRegistry: IProjectRegistry;
  private readonly workEngine: WorkEngine;
  private readonly approvalCenter: ApprovalCenter;
  private readonly workOrderOrchestrator?: WorkOrderOrchestrator;
  private readonly autonomyGovernance?: AutonomyGovernance;
  private readonly repository?: SqliteStage7Repository;
  private readonly auditService?: AuditService;
  private readonly eventBus?: SynapseEventBus;
  private readonly circuitBreakerMaxFailures: number;

  private readonly inMemoryRuns = new Map<string, OrchestrationRunRecord>();
  private readonly inMemoryCheckpoints = new Map<string, OrchestrationCheckpointRecord[]>();
  private readonly activeRunControllers = new Map<
    string,
    { controller: AbortController; cancelled: boolean }
  >();

  constructor(options: MultiAgentOrchestratorOptions) {
    this.agentRegistry = options.agentRegistry;
    this.agentRuntime = options.agentRuntime;
    this.actorRegistry = options.actorRegistry;
    this.handoffLedger = options.handoffLedger;
    this.projectRegistry = options.projectRegistry;
    this.workEngine = options.workEngine;
    this.approvalCenter = options.approvalCenter;
    this.workOrderOrchestrator = options.workOrderOrchestrator;
    this.autonomyGovernance = options.autonomyGovernance;
    this.repository = options.repository;
    this.auditService = options.auditService;
    this.eventBus = options.eventBus;
    this.circuitBreakerMaxFailures = options.circuitBreakerMaxFailures ?? 4;
  }

  public getRun(runId: string): OrchestrationRunRecord | null {
    return this.repository?.getOrchestrationRun(runId) ?? this.inMemoryRuns.get(runId) ?? null;
  }

  public listRuns(filter?: {
    projectId?: string;
    workOrderId?: string;
    status?: OrchestrationRunRecord["status"];
    limit?: number;
  }): OrchestrationRunRecord[] {
    if (this.repository) {
      return this.repository.listOrchestrationRuns(filter);
    }
    let runs = [...this.inMemoryRuns.values()];
    if (filter?.projectId) runs = runs.filter((r) => r.projectId === filter.projectId);
    if (filter?.workOrderId) runs = runs.filter((r) => r.workOrderId === filter.workOrderId);
    if (filter?.status) runs = runs.filter((r) => r.status === filter.status);
    const sorted = runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return filter?.limit !== undefined ? sorted.slice(0, Math.max(1, filter.limit)) : sorted;
  }

  public listCheckpoints(runId: string): OrchestrationCheckpointRecord[] {
    return this.repository?.listCheckpoints(runId) ?? this.inMemoryCheckpoints.get(runId) ?? [];
  }

  public cancelRun(
    runId: string,
    reason = "Cancelled by operator",
    actorId?: string,
  ): OrchestrationRunRecord {
    const run = this.getRun(runId);
    if (!run) {
      throw new ValidationError(`Orchestration run '${runId}' not found`);
    }
    if (run.status === "COMPLETED" || run.status === "FAILED" || run.status === "CANCELLED") {
      throw new ValidationError(
        `Orchestration run '${runId}' is already in terminal state '${run.status}'`,
      );
    }

    const active = this.activeRunControllers.get(runId);
    if (active) {
      active.cancelled = true;
      active.controller.abort(new Error(reason));
    }

    return this.finalizeCancelledRun(run, reason, actorId);
  }

  private finalizeCancelledRun(
    run: OrchestrationRunRecord,
    reason: string,
    actorId?: string,
  ): OrchestrationRunRecord {
    const now = new Date().toISOString();
    const safeReason = redactText(reason);
    for (const node of run.nodes) {
      if (
        node.status === "PENDING" ||
        node.status === "READY" ||
        node.status === "RUNNING" ||
        node.status === "WAITING_APPROVAL"
      ) {
        node.status = "CANCELLED";
        node.error = safeReason;
        node.completedAt = now;
        this.saveCheckpoint({
          id: crypto.randomUUID(),
          runId: run.id,
          taskKey: node.key,
          state: "CANCELLED",
          idempotencyKey: `${run.id}:${node.key}:cancelled:${node.attemptCount}`,
          outputDigest: null,
          outputSummary: safeReason,
          attemptNumber: Math.max(1, node.attemptCount),
          createdAt: now,
        });
      }
    }

    run.status = "CANCELLED";
    run.updatedAt = now;
    run.completedAt = now;
    this.persistRun(run);
    this.auditService?.record({
      taskId: `orch-${run.id.slice(0, 12)}`,
      actor: actorId ?? "operator-local",
      operation: "orchestration.cancel",
      category: "system",
      workingDirectory: ".",
      policyLevel: "AUTO",
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      status: "CANCELLED",
      exitCode: 0,
      durationMs: 0,
      input: { runId: run.id, workOrderId: run.workOrderId, reason: safeReason },
    });
    return run;
  }

  public cancelAllActiveRuns(reason = "Runtime shutting down"): number {
    let count = 0;
    for (const [runId, entry] of this.activeRunControllers.entries()) {
      entry.cancelled = true;
      entry.controller.abort(new Error(reason));
      count += 1;
      this.activeRunControllers.delete(runId);
    }
    return count;
  }

  public async startAndRun(
    rawInput: StartOrchestrationInput,
    opts?: {
      signal?: AbortSignal;
      budget?: ExecutionBudgetConfig;
      initiatedBy?: string;
    },
  ): Promise<OrchestrationRunRecord> {
    const parsed = StartOrchestrationInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ValidationError("Invalid orchestration request", {
        details: { issues: parsed.error.issues },
      });
    }
    const input = parsed.data;

    // 1. Validate project existence & active status (project isolation)
    const project = this.projectRegistry.getProjectById(input.projectId);
    if (!project) {
      throw new ValidationError(`Project '${input.projectId}' not found`);
    }
    if (project.status !== "ACTIVE") {
      throw new PolicyDeniedError(`Project '${project.id}' is not ACTIVE (${project.status})`);
    }

    // 2. Validate coordinator agent & server-verified actor principal
    const coordinator = this.agentRegistry.getByRole("COORDINATOR");
    if (!coordinator) {
      throw new ValidationError("No active COORDINATOR agent is registered");
    }
    const coordPrincipal = this.actorRegistry.resolveVerifiedPrincipal(coordinator.actorId);
    if (coordPrincipal.actorKind === "HUMAN") {
      throw new PolicyDeniedError("Coordinator agent cannot bind to HUMAN actor");
    }

    // 3. Classify complexity, risk, and strategy
    const classification = classifyObjective(input.objective);
    const strategy = input.strategy ?? classification.recommendedStrategy;

    // 4. Build and validate DAG nodes (cycles, maxAgents, maxHandoffDepth)
    const nodes = input.customNodes
      ? this.buildCustomNodes(input.customNodes)
      : this.decomposeObjective(input.objective, strategy, classification.hasMutatingIntent);

    // Server-side mutating-intent classification across ALL strategies and customNodes
    for (const node of nodes) {
      if (node.assignedRole !== "REVIEWER" && MUTATING_OBJECTIVE_PATTERN.test(node.objective)) {
        node.hasSideEffects = true;
      }
    }
    if (classification.hasMutatingIntent && !nodes.some((n) => n.hasSideEffects)) {
      const targetNode =
        nodes.find((n) => n.assignedRole === "DEVELOPER") ??
        nodes.find((n) => n.assignedRole === "ANALYST") ??
        nodes.find((n) => n.assignedRole !== "REVIEWER");
      if (targetNode) {
        targetNode.hasSideEffects = true;
      }
    }

    // Enforce OBSERVE autonomy policy (fail-closed — throws PolicyDeniedError)
    const hasMutatingWork = classification.hasMutatingIntent || nodes.some((n) => n.hasSideEffects);
    if (input.autonomyLevel === "OBSERVE" && hasMutatingWork) {
      if (this.autonomyGovernance) {
        this.autonomyGovernance.assertAllowed("OBSERVE", "EXECUTE_WORKSPACE_MUTATION");
      } else {
        throw new PolicyDeniedError(
          "Mutating orchestration objectives are prohibited in OBSERVE autonomy mode",
          { details: { autonomyLevel: "OBSERVE", projectId: project.id } },
        );
      }
    }

    // Autonomy guardrail: any node with side effects MUST require human approval in ApprovalCenter
    for (const node of nodes) {
      if (node.hasSideEffects) {
        node.requiresHumanApproval = true;
      }
    }

    const maxDepth = validateDagAndDepth(nodes, input.maxAgents, input.maxHandoffDepth);

    // 5. Create or link governed WorkOrder + root WorkItem
    let workOrderId = input.workOrderId;
    if (workOrderId) {
      const existingOrder = this.handoffLedger.getWorkOrder(workOrderId);
      if (!existingOrder) {
        throw new ValidationError(`WorkOrder '${workOrderId}' not found`);
      }
      if (existingOrder.projectId !== project.id) {
        throw new PolicyDeniedError(
          `WorkOrder '${workOrderId}' belongs to another project ('${existingOrder.projectId}') and cannot be used in project '${project.id}'`,
        );
      }
      if (
        existingOrder.status === "CLOSED" ||
        existingOrder.status === "CANCELLED" ||
        existingOrder.status === "APPROVED" ||
        existingOrder.status === "ESCALATED_TO_HUMAN"
      ) {
        throw new ValidationError(
          `WorkOrder '${workOrderId}' is in non-executable status '${existingOrder.status}'`,
        );
      }
    } else {
      const hasHighRiskNode = nodes.some((n) => n.hasSideEffects || n.requiresHumanApproval);
      const order = this.handoffLedger.createWorkOrder({
        projectId: project.id,
        objective: redactText(input.objective),
        createdBy: coordPrincipal.actorId,
        assignedTo: coordPrincipal.actorId,
        riskLevel: hasHighRiskNode ? "HIGH" : "MEDIUM",
        acceptanceCriteria: [
          "All planned specialist agent tasks completed or reconciled",
          "Independent Reviewer evaluation recorded via ReviewVerdict",
          "Final consolidated result persisted with provenance",
        ],
        requestedCapabilities: ["synapse.file.read", "synapse.workorder.update"],
      });
      workOrderId = order.orderId;
    }

    // Create a linked WorkItem in WorkEngine for full Stage 6.4 visibility
    const rootWork = this.workEngine.createWork({
      projectId: project.id,
      title: `Multi-Agent Run (${strategy})`,
      objective: redactText(input.objective),
      priority: classification.complexity === "HIGH" ? "HIGH" : "MEDIUM",
    });
    if (this.workOrderOrchestrator) {
      await this.workOrderOrchestrator.addOrLinkWorkItem({
        orderId: workOrderId,
        actorId: coordPrincipal.actorId,
        existingWorkId: rootWork.id,
        linkRole: "PRIMARY",
      });
    }

    const now = new Date().toISOString();
    const runId = crypto.randomUUID();
    const run: OrchestrationRunRecord = {
      id: runId,
      correlationId: `orch-${runId.slice(0, 12)}`,
      projectId: project.id,
      workOrderId,
      rootWorkId: rootWork.id,
      objective: redactText(input.objective),
      complexity: classification.complexity,
      strategy,
      autonomyLevel: input.autonomyLevel,
      routingMode: input.routingMode,
      coordinatorAgentId: coordinator.id,
      status: "PLANNING",
      maxAgents: input.maxAgents,
      maxHandoffDepth: input.maxHandoffDepth,
      currentHandoffDepth: maxDepth,
      nodes,
      handoffs: [],
      reviewVerdictId: null,
      reviewApproved: false,
      finalSummary: null,
      totalTokens: null,
      knownCostUsd: 0,
      unknownCostCalls: 0,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    this.persistRun(run);

    return this.executeRunInternal(run, {
      preferredProviderId: input.preferredProviderId,
      preferredModelId: input.preferredModelId,
      manualProviderId: input.manualProviderId,
      manualModelId: input.manualModelId,
      maxConcurrentAgents: input.maxConcurrentAgents,
      continueOnPartialFailure: input.continueOnPartialFailure,
      budget: opts?.budget ?? input.budget,
      signal: opts?.signal,
      initiatedBy: opts?.initiatedBy,
    });
  }

  /**
   * Resumes an interrupted, waiting-approval, or failed orchestration run from
   * persistent checkpoints without ever re-executing already-completed nodes.
   */
  public async recoverRun(
    runId: string,
    opts?: {
      preferredProviderId?: string;
      preferredModelId?: string;
      manualProviderId?: string;
      manualModelId?: string;
      maxConcurrentAgents?: number;
      continueOnPartialFailure?: boolean;
      budget?: ExecutionBudgetConfig;
      signal?: AbortSignal;
      initiatedBy?: string;
    },
  ): Promise<OrchestrationRunRecord> {
    const run = this.getRun(runId);
    if (!run) {
      throw new ValidationError(`Orchestration run '${runId}' not found`);
    }
    if (run.status === "COMPLETED" || run.status === "CANCELLED" || run.status === "IN_REVIEW") {
      return run;
    }

    const checkpoints = this.listCheckpoints(run.id);
    const completedKeys = new Set(
      checkpoints.filter((cp) => cp.state === "COMPLETED").map((cp) => cp.taskKey),
    );

    // Reconcile node statuses against authoritative checkpoints & ApprovalCenter
    for (const node of run.nodes) {
      if (
        completedKeys.has(node.key) &&
        typeof node.resultArtifact === "string" &&
        node.resultArtifact.trim().length > 0
      ) {
        node.status = "COMPLETED";
        continue;
      }
      if (node.approvalId) {
        const approval = this.approvalCenter.getById(node.approvalId);
        if (approval?.status === "DENIED") {
          node.status = "FAILED";
          node.error = `Human approval denied (${approval.decisionNote ?? "denied"})`;
          continue;
        }
        if (node.status === "WAITING_APPROVAL" && approval?.status === "APPROVED") {
          // Consume verified single-use human approval before allowing execution
          this.approvalCenter.revalidateAndConsume({
            approvalId: node.approvalId,
            operation: `orchestration.node:${node.key}`,
            affectedResources: [run.projectId, run.workOrderId, node.key],
            expectedImpact: node.objective.slice(0, 200),
            reason: `Orchestration node '${node.title}' requires explicit human approval`,
            payloadDigest: this.computeNodeApprovalDigest(run, node),
            consumedBy: run.coordinatorAgentId,
          });
          node.requiresHumanApproval = false;
          node.status = "PENDING";
          node.error = null;
          continue;
        }
      }
      if (node.status === "RUNNING" || node.status === "FAILED" || node.status === "SKIPPED") {
        node.status = "PENDING";
        node.error = null;
      }
    }

    run.updatedAt = new Date().toISOString();
    this.persistRun(run);

    return this.executeRunInternal(run, {
      preferredProviderId: opts?.preferredProviderId,
      preferredModelId: opts?.preferredModelId,
      manualProviderId: opts?.manualProviderId,
      manualModelId: opts?.manualModelId,
      maxConcurrentAgents: opts?.maxConcurrentAgents ?? 3,
      continueOnPartialFailure: opts?.continueOnPartialFailure ?? false,
      budget: opts?.budget,
      signal: opts?.signal,
      initiatedBy: opts?.initiatedBy,
    });
  }

  private async executeRunInternal(
    run: OrchestrationRunRecord,
    opts: {
      preferredProviderId?: string;
      preferredModelId?: string;
      manualProviderId?: string;
      manualModelId?: string;
      maxConcurrentAgents: number;
      continueOnPartialFailure: boolean;
      budget?: ExecutionBudgetConfig;
      signal?: AbortSignal;
      initiatedBy?: string;
    },
  ): Promise<OrchestrationRunRecord> {
    if (this.activeRunControllers.has(run.id)) {
      throw new ValidationError(
        `Orchestration run '${run.id}' is already executing; duplicate execution prevented`,
      );
    }

    const controller = new AbortController();
    const activeEntry = { controller, cancelled: false };
    this.activeRunControllers.set(run.id, activeEntry);
    const onExternalAbort = () => controller.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const coordinator = this.agentRegistry.getAgent(run.coordinatorAgentId);
    const coordActorId = coordinator?.actorId ?? "synapse-agent-coordinator";

    // Transition WorkOrder into IN_PROGRESS when still OPEN/ASSIGNED
    const currentOrder = this.handoffLedger.getWorkOrder(run.workOrderId);
    if (currentOrder && (currentOrder.status === "OPEN" || currentOrder.status === "ASSIGNED")) {
      this.handoffLedger.transitionWorkOrder({
        orderId: run.workOrderId,
        toStatus: "IN_PROGRESS",
        actorId: coordActorId,
        reason: `Multi-agent orchestration run ${run.id} started (${run.strategy})`,
      });
    }

    const project = this.projectRegistry.getProjectById(run.projectId);
    const projectSummary = project
      ? `Project: ${project.name} (${project.id}) | Workspace: ${project.rootPath}`
      : undefined;

    run.status = "RUNNING";
    run.updatedAt = new Date().toISOString();
    this.persistRun(run);

    let totalFailures = 0;

    try {
      while (true) {
        if (activeEntry.cancelled) {
          return this.getRun(run.id) ?? run;
        }
        if (controller.signal.aborted) {
          activeEntry.cancelled = true;
          return this.finalizeCancelledRun(
            run,
            "Orchestration aborted by cancellation signal",
            opts.initiatedBy,
          );
        }

        const completedKeys = new Set(
          run.nodes.filter((n) => n.status === "COMPLETED").map((n) => n.key),
        );
        const failedKeys = new Set(
          run.nodes
            .filter((n) => n.status === "FAILED" || n.status === "SKIPPED")
            .map((n) => n.key),
        );

        // Skip downstream nodes whose required dependency failed (unless continueOnPartialFailure allows proceeding)
        for (const node of run.nodes) {
          if (node.status === "PENDING") {
            const hasFailedDep = node.dependsOn.some((dep) => failedKeys.has(dep));
            if (hasFailedDep && !opts.continueOnPartialFailure) {
              node.status = "SKIPPED";
              node.error = "Skipped due to upstream task failure";
              node.completedAt = new Date().toISOString();
            }
          }
        }

        // Find all runnable nodes whose dependencies are satisfied
        const runnable = run.nodes.filter((node) => {
          if (node.status !== "PENDING" && node.status !== "READY") return false;
          return node.dependsOn.every((dep) =>
            opts.continueOnPartialFailure
              ? completedKeys.has(dep) || failedKeys.has(dep)
              : completedKeys.has(dep),
          );
        });

        if (runnable.length === 0) {
          break;
        }

        // Gate nodes requiring explicit human approval BEFORE executing them
        let pausedOnApproval = false;
        const readyToExecute: OrchestrationTaskNode[] = [];
        for (const node of runnable) {
          if (node.requiresHumanApproval) {
            const approval = this.approvalCenter.requestApproval({
              workId: run.rootWorkId ?? run.id,
              taskId: node.key,
              projectId: run.projectId,
              operation: `orchestration.node:${node.key}`,
              affectedResources: [run.projectId, run.workOrderId, node.key],
              expectedImpact: node.objective.slice(0, 200),
              reason: `Orchestration node '${node.title}' requires explicit human approval`,
              requestedBy: coordActorId,
              riskLevel: "HIGH",
              payloadDigest: this.computeNodeApprovalDigest(run, node),
            });
            node.status = "WAITING_APPROVAL";
            node.approvalId = approval.id;
            this.saveCheckpoint({
              id: crypto.randomUUID(),
              runId: run.id,
              taskKey: node.key,
              state: "WAITING_APPROVAL",
              idempotencyKey: `${run.id}:${node.key}:approval:${approval.id}`,
              outputDigest: null,
              outputSummary: `Waiting for human approval ${approval.id}`,
              attemptNumber: Math.max(1, node.attemptCount),
              createdAt: new Date().toISOString(),
            });
            pausedOnApproval = true;
          } else {
            readyToExecute.push(node);
          }
        }

        if (pausedOnApproval && readyToExecute.length === 0) {
          run.status = "WAITING_APPROVAL";
          run.updatedAt = new Date().toISOString();
          this.persistRun(run);
          return run;
        }

        // Execute batch with bounded parallelism (sequential if strategy === SEQUENTIAL)
        const concurrency =
          run.strategy === "SEQUENTIAL" ? 1 : Math.max(1, opts.maxConcurrentAgents);
        const batch = readyToExecute.slice(0, concurrency);

        const batchResults = await Promise.all(
          batch.map((node) =>
            this.executeSingleNode(run, node, {
              preferredProviderId: opts.preferredProviderId,
              preferredModelId: opts.preferredModelId,
              manualProviderId: opts.manualProviderId,
              manualModelId: opts.manualModelId,
              budget: opts.budget,
              projectSummary,
              signal: controller.signal,
            }),
          ),
        );

        if (activeEntry.cancelled) {
          return this.getRun(run.id) ?? run;
        }

        for (const result of batchResults) {
          if (!result.ok) {
            totalFailures += 1;
          }
        }

        run.updatedAt = new Date().toISOString();
        this.persistRun(run);

        if (totalFailures >= this.circuitBreakerMaxFailures) {
          for (const node of run.nodes) {
            if (node.status === "PENDING" || node.status === "READY") {
              node.status = "SKIPPED";
              node.error = `Circuit breaker tripped after ${totalFailures} node failures`;
            }
          }
          break;
        }

        if (pausedOnApproval) {
          run.status = "WAITING_APPROVAL";
          run.updatedAt = new Date().toISOString();
          this.persistRun(run);
          return run;
        }
      }

      if (activeEntry.cancelled) {
        return this.getRun(run.id) ?? run;
      }
      if (controller.signal.aborted) {
        activeEntry.cancelled = true;
        return this.finalizeCancelledRun(
          run,
          "Orchestration aborted by cancellation signal",
          opts.initiatedBy,
        );
      }

      // Recompute aggregate token/cost telemetry honestly
      this.recomputeAggregateTelemetry(run);

      const waitingApproval = run.nodes.some((n) => n.status === "WAITING_APPROVAL");
      if (waitingApproval) {
        run.status = "WAITING_APPROVAL";
        run.updatedAt = new Date().toISOString();
        this.persistRun(run);
        return run;
      }

      const anyFailed = run.nodes.some((n) => n.status === "FAILED");
      const anyCompleted = run.nodes.some((n) => n.status === "COMPLETED");
      const allCompleted = run.nodes.every((n) => n.status === "COMPLETED");

      // Record RunReceipt & Independent ReviewVerdict on the WorkOrder
      await this.finalizeWorkOrderGovernance(run, coordActorId, allCompleted);

      // Prefer consolidated/non-reviewer deliverable for finalSummary rather than raw VERDICT text
      const consolidationNode = run.nodes.find(
        (n) =>
          n.status === "COMPLETED" &&
          (n.key === "coordinator-consolidation" || n.key === "consensus-synthesis"),
      );
      const lastDeliverable =
        consolidationNode ??
        [...run.nodes]
          .reverse()
          .find((n) => n.status === "COMPLETED" && n.assignedRole !== "REVIEWER") ??
        [...run.nodes].reverse().find((n) => n.status === "COMPLETED");
      run.finalSummary = lastDeliverable?.resultArtifact ?? lastDeliverable?.resultSummary ?? null;

      const finishedAt = new Date().toISOString();
      if (allCompleted && run.reviewApproved) {
        run.status = "COMPLETED";
        run.completedAt = finishedAt;
      } else if (allCompleted && !run.reviewApproved) {
        run.status = "IN_REVIEW";
      } else if (anyFailed && anyCompleted) {
        run.status = "PARTIAL";
        run.completedAt = finishedAt;
      } else {
        run.status = "FAILED";
        run.completedAt = finishedAt;
      }

      run.updatedAt = finishedAt;
      this.persistRun(run);
      return run;
    } catch (error) {
      if (!activeEntry.cancelled) {
        const failedAt = new Date().toISOString();
        run.status = "FAILED";
        run.updatedAt = failedAt;
        run.completedAt = failedAt;
        run.finalSummary = redactText(error instanceof Error ? error.message : String(error));
        this.persistRun(run);
      }
      throw error;
    } finally {
      this.activeRunControllers.delete(run.id);
      opts.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private async executeSingleNode(
    run: OrchestrationRunRecord,
    node: OrchestrationTaskNode,
    opts: {
      preferredProviderId?: string;
      preferredModelId?: string;
      manualProviderId?: string;
      manualModelId?: string;
      budget?: ExecutionBudgetConfig;
      projectSummary?: string;
      signal: AbortSignal;
    },
  ): Promise<{ ok: boolean }> {
    // Idempotency check: skip ONLY when both COMPLETED checkpoint AND persisted artifact exist
    const existingCompleted = this.listCheckpoints(run.id).find(
      (cp) => cp.taskKey === node.key && cp.state === "COMPLETED",
    );
    if (
      existingCompleted &&
      typeof node.resultArtifact === "string" &&
      node.resultArtifact.trim().length > 0
    ) {
      node.status = "COMPLETED";
      node.checkpointId = existingCompleted.id;
      return { ok: true };
    }

    const upstreamNodes = node.dependsOn
      .map((depKey) => run.nodes.find((n) => n.key === depKey))
      .filter((n): n is OrchestrationTaskNode => Boolean(n && n.status === "COMPLETED"));

    const maxAttempts = Math.max(1, node.maxRetries + 1);
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (opts.signal.aborted) {
        node.status = "CANCELLED";
        node.error = "Cancelled during execution";
        return { ok: false };
      }

      node.status = "RUNNING";
      node.attemptCount += 1;
      node.startedAt = node.startedAt ?? new Date().toISOString();
      node.error = null;

      this.saveCheckpoint({
        id: crypto.randomUUID(),
        runId: run.id,
        taskKey: node.key,
        state: "STARTED",
        idempotencyKey: `${run.id}:${node.key}:started:${node.attemptCount}`,
        outputDigest: null,
        outputSummary: null,
        attemptNumber: node.attemptCount,
        createdAt: new Date().toISOString(),
      });

      try {
        const result = await this.agentRuntime.executeAgentTask({
          runId: run.id,
          correlationId: run.correlationId,
          projectId: run.projectId,
          workOrderId: run.workOrderId,
          workId: run.rootWorkId,
          node,
          upstreamNodes,
          handoffDepth: Math.max(
            1,
            upstreamNodes.length > 0 ? this.computeNodeDepth(run, node.key) : 0,
          ),
          routingModeOverride: run.routingMode,
          complexity: run.complexity,
          preferredProviderId: opts.preferredProviderId,
          preferredModelId: opts.preferredModelId,
          manualProviderId: opts.manualProviderId,
          manualModelId: opts.manualModelId,
          budget: opts.budget,
          projectSummary: opts.projectSummary,
          signal: opts.signal,
        });

        for (const handoff of result.handoffs) {
          run.handoffs.push(handoff);
          this.repository?.recordHandoff(handoff);
          this.eventBus?.emit("orchestration:handoff", handoff);
        }

        const completedAt = new Date().toISOString();
        const cpId = crypto.randomUUID();
        this.saveCheckpoint({
          id: cpId,
          runId: run.id,
          taskKey: node.key,
          state: "COMPLETED",
          idempotencyKey: `${run.id}:${node.key}:completed`,
          outputDigest: result.contentDigest,
          outputSummary: result.summary,
          attemptNumber: node.attemptCount,
          createdAt: completedAt,
        });

        node.status = "COMPLETED";
        node.checkpointId = cpId;
        node.resultSummary = result.summary;
        node.resultArtifact = result.outputText;
        node.provenance = result.provenance;
        node.completedAt = completedAt;
        // Persist node artifact immediately so parallel crashes never leave orphan checkpoints without artifacts
        if (!this.activeRunControllers.get(run.id)?.cancelled) {
          run.updatedAt = completedAt;
          this.persistRun(run);
        }
        return { ok: true };
      } catch (error) {
        lastError = redactText(error instanceof Error ? error.message : String(error));
        if (opts.signal.aborted) {
          const cancelledAt = new Date().toISOString();
          node.status = "CANCELLED";
          node.error = "Cancelled during execution";
          node.completedAt = cancelledAt;
          return { ok: false };
        }
        // Non-retryable governance, identity, approval, validation, or resource errors
        if (
          error instanceof PolicyDeniedError ||
          error instanceof IdentityError ||
          error instanceof ApprovalDeniedError ||
          error instanceof ValidationError ||
          error instanceof ResourceLimitError
        ) {
          break;
        }
      }
    }

    const failedAt = new Date().toISOString();
    const failCpId = crypto.randomUUID();
    this.saveCheckpoint({
      id: failCpId,
      runId: run.id,
      taskKey: node.key,
      state: "FAILED",
      idempotencyKey: `${run.id}:${node.key}:failed:${node.attemptCount}`,
      outputDigest: null,
      outputSummary: lastError,
      attemptNumber: node.attemptCount,
      createdAt: failedAt,
    });
    node.status = "FAILED";
    node.checkpointId = failCpId;
    node.error = lastError ?? "Agent task failed";
    node.completedAt = failedAt;
    return { ok: false };
  }

  private async finalizeWorkOrderGovernance(
    run: OrchestrationRunRecord,
    coordActorId: string,
    allCompleted: boolean,
  ): Promise<void> {
    const order = this.handoffLedger.getWorkOrder(run.workOrderId);
    if (!order || order.status === "CLOSED") return;

    const errors = run.nodes
      .filter((n) => n.status === "FAILED" && n.error)
      .map((n) => `${n.key}: ${n.error}`);

    const receipt = this.handoffLedger.recordRunReceipt({
      orderId: run.workOrderId,
      actorId: coordActorId,
      resultsSummary: `Multi-agent orchestration ${run.id} (${run.strategy}): ${run.nodes.filter((n) => n.status === "COMPLETED").length}/${run.nodes.length} nodes completed.`,
      checksPassed: allCompleted && errors.length === 0,
      errors,
      commandsExecuted: run.nodes.map((n) => `agent:${n.assignedAgentId}:${n.key}`),
      submitForReview: allCompleted && errors.length === 0,
    });

    // Submit independent ReviewVerdict ONLY when a verified REVIEWER_AGENT transitively reviewed ALL non-reviewer deliverables
    // (prevents post-review consolidation or unreviewed parallel branches from altering approved deliverables)
    const reviewerNode = [...run.nodes]
      .reverse()
      .find((n) => n.assignedRole === "REVIEWER" && n.status === "COMPLETED");

    const collectTransitiveAncestors = (startKey: string): Set<string> => {
      const visited = new Set<string>();
      const queue = [startKey];
      while (queue.length > 0) {
        const key = queue.shift() as string;
        const found = run.nodes.find((n) => n.key === key);
        if (!found) continue;
        for (const dep of found.dependsOn) {
          if (!visited.has(dep)) {
            visited.add(dep);
            queue.push(dep);
          }
        }
      }
      return visited;
    };

    const nonReviewerNodes = run.nodes.filter((n) => n.assignedRole !== "REVIEWER");
    const reviewerAncestors = reviewerNode
      ? collectTransitiveAncestors(reviewerNode.key)
      : new Set<string>();
    const allDeliverablesReviewed =
      reviewerNode !== undefined &&
      nonReviewerNodes.length > 0 &&
      nonReviewerNodes.every((n) => n.status === "COMPLETED" && reviewerAncestors.has(n.key));
    // Direct deliverables inspected by the Reviewer (e.g. coordinator-consolidation / final deliverable)
    // must have clean provenance; earlier quarantined upstream nodes are safe once sanitized downstream.
    const directReviewedDeliverables = reviewerNode
      ? reviewerNode.dependsOn
          .map((depKey) => run.nodes.find((n) => n.key === depKey))
          .filter((n): n is OrchestrationTaskNode =>
            Boolean(n && n.status === "COMPLETED" && n.assignedRole !== "REVIEWER"),
          )
      : [];
    const directDeliverablesProvenanceValid =
      directReviewedDeliverables.length > 0 &&
      directReviewedDeliverables.every((n) => n.provenance?.validated !== false);

    const hasReviewedDeliverable = allDeliverablesReviewed && directDeliverablesProvenanceValid;

    if (reviewerNode && hasReviewedDeliverable && allCompleted && errors.length === 0) {
      const reviewerAgent = this.agentRegistry.getAgent(reviewerNode.assignedAgentId);
      const reviewerActorId = reviewerAgent?.actorId ?? "synapse-agent-reviewer";
      const reviewerPrincipal = this.actorRegistry.resolveVerifiedPrincipal(reviewerActorId);
      if (reviewerPrincipal.actorKind !== "REVIEWER_AGENT" || reviewerActorId === coordActorId) {
        run.reviewApproved = false;
        return;
      }

      const reviewText = reviewerNode.resultArtifact ?? "";
      const injectionCheck = scanForPromptInjection(reviewText);
      // Fail-closed review parsing: requires explicit VERDICT: APPROVED, no contradictory verdict, and zero injections
      const explicitlyApproved =
        /^\s*VERDICT\s*:\s*APPROVED\b/im.test(reviewText) &&
        !/\bVERDICT\s*:\s*(CHANGES_REQUESTED|REJECTED)\b/i.test(reviewText) &&
        !injectionCheck.detected;

      // Respect Stage 6 invariant: non-HUMAN reviewer cannot approve HIGH/CRITICAL orders
      const requiresHumanApproval = order.riskLevel === "HIGH" || order.riskLevel === "CRITICAL";
      if (explicitlyApproved && requiresHumanApproval) {
        this.handoffLedger.transitionWorkOrder({
          orderId: run.workOrderId,
          toStatus: "ESCALATED_TO_HUMAN",
          actorId: coordActorId,
          reason: `Independent agent review (${reviewerActorId}) passed; human-only approval required for HIGH/CRITICAL WorkOrder`,
        });
        run.reviewVerdictId = null;
        run.reviewApproved = false;
        return;
      }

      const outcome = explicitlyApproved ? "APPROVED" : "CHANGES_REQUESTED";

      const result = this.handoffLedger.recordReviewVerdict({
        orderId: run.workOrderId,
        receiptId: receipt.receiptId,
        reviewerId: reviewerActorId,
        outcome,
        evaluatedCriteria: order.acceptanceCriteria,
        findings: [redactText(reviewerNode.resultSummary ?? "Independent review completed")],
        risks: injectionCheck.detected
          ? [`Prompt injection patterns flagged: ${injectionCheck.patterns.join(", ")}`]
          : [],
        justification:
          outcome === "APPROVED"
            ? "Independent Reviewer verified orchestration outputs and acceptance criteria."
            : "Independent Reviewer did not issue an explicit clean VERDICT: APPROVED.",
        requiresReexecution: outcome !== "APPROVED",
      });

      run.reviewVerdictId = result.verdict.verdictId;
      run.reviewApproved = outcome === "APPROVED";
    } else if (allCompleted && errors.length === 0) {
      // No dedicated Reviewer node reviewed an upstream deliverable: keep reviewApproved=false
      run.reviewApproved = false;
    }
  }

  private decomposeObjective(
    objective: string,
    strategy: OrchestrationStrategyKind,
    hasMutatingIntent: boolean,
  ): OrchestrationTaskNode[] {
    const pickAgent = (role: AgentRole): string => {
      const found = this.agentRegistry.getByRole(role);
      if (!found) {
        throw new ValidationError(`No registered agent available for role '${role}'`);
      }
      return found.id;
    };

    const makeNode = (params: {
      key: string;
      title: string;
      objective: string;
      role: AgentRole;
      dependsOn?: string[];
      parallelGroup?: string;
      hasSideEffects?: boolean;
    }): OrchestrationTaskNode => ({
      key: params.key,
      title: params.title,
      objective: params.objective,
      assignedAgentId: pickAgent(params.role),
      assignedRole: params.role,
      dependsOn: params.dependsOn ?? [],
      parallelGroup: params.parallelGroup,
      profile: defaultProfileForRole(params.role),
      requiresHumanApproval: Boolean(params.hasSideEffects),
      hasSideEffects: Boolean(params.hasSideEffects),
      contextScopes: ["project", "memories", "upstream"],
      status: "PENDING",
      approvalId: null,
      checkpointId: null,
      attemptCount: 0,
      maxRetries: 1,
      resultSummary: null,
      resultArtifact: null,
      provenance: null,
      error: null,
      startedAt: null,
      completedAt: null,
    });

    switch (strategy) {
      case "SEQUENTIAL":
        return [
          makeNode({
            key: "architect-assessment",
            title: "Architectural Assessment",
            objective: `Analyze architecture and key constraints for: ${objective}`,
            role: "ARCHITECT",
          }),
          makeNode({
            key: "analyst-plan",
            title: "Structured Findings & Plan",
            objective: `Structure findings, risks, and prioritized actions for: ${objective}`,
            role: "ANALYST",
            dependsOn: ["architect-assessment"],
            hasSideEffects: hasMutatingIntent,
          }),
          makeNode({
            key: "coordinator-consolidation",
            title: "Final Consolidated Deliverable",
            objective: `Consolidate architecture assessment and prioritized plan into final deliverable for: ${objective}`,
            role: "COORDINATOR",
            dependsOn: ["architect-assessment", "analyst-plan"],
          }),
          makeNode({
            key: "independent-review",
            title: "Independent Review",
            objective: `Critically review the consolidated deliverable for risks, evidence, and governance compliance for: ${objective}`,
            role: "REVIEWER",
            dependsOn: ["coordinator-consolidation"],
          }),
        ];

      case "PARALLEL":
        return [
          makeNode({
            key: "architect-track",
            title: "Architecture Track",
            objective: `Evaluate system architecture for: ${objective}`,
            role: "ARCHITECT",
            parallelGroup: "discovery",
          }),
          makeNode({
            key: "research-track",
            title: "Technical Research Track",
            objective: `Gather grounded technical evidence and best practices for: ${objective}`,
            role: "RESEARCHER",
            parallelGroup: "discovery",
          }),
          makeNode({
            key: "analyst-track",
            title: "Risk & Impact Analysis Track",
            objective: `Identify risks, gaps, and impact criteria for: ${objective}`,
            role: "ANALYST",
            parallelGroup: "discovery",
            hasSideEffects: hasMutatingIntent,
          }),
          makeNode({
            key: "coordinator-consolidation",
            title: "Consolidated Synthesis",
            objective: `Consolidate all parallel specialist tracks into a single coherent deliverable for: ${objective}`,
            role: "COORDINATOR",
            dependsOn: ["architect-track", "research-track", "analyst-track"],
          }),
          makeNode({
            key: "independent-review",
            title: "Independent Review",
            objective: `Audit the consolidated synthesis and parallel evidence for consistency and security risks for: ${objective}`,
            role: "REVIEWER",
            dependsOn: ["coordinator-consolidation"],
          }),
        ];

      case "REVIEW_BASED":
        return [
          makeNode({
            key: "primary-execution",
            title: hasMutatingIntent
              ? "Governed Engineering Proposal"
              : "Primary Technical Analysis",
            objective: `Execute primary specialist analysis for: ${objective}`,
            role: hasMutatingIntent ? "DEVELOPER" : "ARCHITECT",
            hasSideEffects: hasMutatingIntent,
          }),
          makeNode({
            key: "independent-review",
            title: "Independent Critical Review",
            objective: `Independently verify quality, safety, and completeness of the primary deliverable for: ${objective}`,
            role: "REVIEWER",
            dependsOn: ["primary-execution"],
          }),
        ];

      case "CONSENSUS":
        return [
          makeNode({
            key: "consensus-architect",
            title: "Independent Perspective — Architect",
            objective: `Provide independent architectural evaluation and score for: ${objective}`,
            role: "ARCHITECT",
            parallelGroup: "consensus-panel",
          }),
          makeNode({
            key: "consensus-researcher",
            title: "Independent Perspective — Researcher",
            objective: `Provide independent evidence-based evaluation and score for: ${objective}`,
            role: "RESEARCHER",
            parallelGroup: "consensus-panel",
          }),
          makeNode({
            key: "consensus-analyst",
            title: "Independent Perspective — Analyst",
            objective: `Provide independent risk/impact evaluation and score for: ${objective}`,
            role: "ANALYST",
            parallelGroup: "consensus-panel",
          }),
          makeNode({
            key: "consensus-synthesis",
            title: "Coordinator Consensus Consolidation",
            objective: `Reconcile agreements and disagreements across all independent evaluations using explicit criteria for: ${objective}`,
            role: "COORDINATOR",
            dependsOn: ["consensus-architect", "consensus-researcher", "consensus-analyst"],
            hasSideEffects: hasMutatingIntent,
          }),
          makeNode({
            key: "independent-review",
            title: "Independent Consensus Audit",
            objective: `Verify the consensus synthesis accurately reflects evidence without omissions for: ${objective}`,
            role: "REVIEWER",
            dependsOn: ["consensus-synthesis"],
          }),
        ];

      default:
        // HIERARCHICAL — (Architect || Researcher) -> Analyst -> Coordinator consolidation -> Independent Reviewer
        return [
          makeNode({
            key: "architect-structure",
            title: "Architecture & Structure Analysis",
            objective: `Analyze the project architecture, boundaries, and structural flaws for: ${objective}`,
            role: "ARCHITECT",
            parallelGroup: "stage-1-investigation",
          }),
          makeNode({
            key: "researcher-evidence",
            title: "Technical Research & Grounding",
            objective: `Gather relevant technical information, constraints, and proven patterns for: ${objective}`,
            role: "RESEARCHER",
            parallelGroup: "stage-1-investigation",
          }),
          makeNode({
            key: "analyst-findings",
            title: "Prioritized Findings & Evolution Proposal",
            objective: `Organize architectural and research findings into a prioritized problem inventory and evolution proposal for: ${objective}`,
            role: "ANALYST",
            dependsOn: ["architect-structure", "researcher-evidence"],
            hasSideEffects: hasMutatingIntent,
          }),
          makeNode({
            key: "coordinator-consolidation",
            title: "Coordinator Final Consolidation",
            objective: `Consolidate the verified architecture analysis, research evidence, and prioritized proposal into the final executive deliverable for: ${objective}`,
            role: "COORDINATOR",
            dependsOn: ["architect-structure", "researcher-evidence", "analyst-findings"],
          }),
          makeNode({
            key: "independent-review",
            title: "Independent Critical Review",
            objective: `Critically evaluate the consolidated final deliverable for risks, missing evidence, and governance compliance for: ${objective}`,
            role: "REVIEWER",
            dependsOn: ["coordinator-consolidation"],
          }),
        ];
    }
  }

  private buildCustomNodes(
    specs: readonly z.output<typeof CustomOrchestrationNodeSchema>[],
  ): OrchestrationTaskNode[] {
    return specs.map((spec) => {
      const agent = spec.agentId
        ? this.agentRegistry.getAgent(spec.agentId)
        : this.agentRegistry.getByRole(spec.role);
      if (!agent) {
        throw new ValidationError(
          `Could not resolve agent for custom node '${spec.key}' (role=${spec.role}, agentId=${spec.agentId ?? "auto"})`,
        );
      }
      if (agent.role !== spec.role) {
        throw new PolicyDeniedError(
          `Custom node '${spec.key}' requested role '${spec.role}' but agent '${agent.id}' has role '${agent.role}'`,
          { details: { taskKey: spec.key, requestedRole: spec.role, agentRole: agent.role } },
        );
      }
      return {
        key: spec.key,
        title: spec.title,
        objective: spec.objective,
        assignedAgentId: agent.id,
        assignedRole: agent.role,
        dependsOn: spec.dependsOn,
        parallelGroup: spec.parallelGroup,
        profile: spec.profile ?? defaultProfileForRole(agent.role),
        requiresHumanApproval: spec.requiresHumanApproval || spec.hasSideEffects,
        hasSideEffects: spec.hasSideEffects,
        contextScopes: ["project", "memories", "upstream"],
        status: "PENDING",
        approvalId: null,
        checkpointId: null,
        attemptCount: 0,
        maxRetries: Math.min(spec.maxRetries, agent.executionLimits.maxRetries),
        resultSummary: null,
        resultArtifact: null,
        provenance: null,
        error: null,
        startedAt: null,
        completedAt: null,
      };
    });
  }

  private computeNodeDepth(run: OrchestrationRunRecord, key: string): number {
    const byKey = new Map(run.nodes.map((n) => [n.key, n]));
    const memo = new Map<string, number>();
    const visiting = new Set<string>();
    const visit = (k: string): number => {
      const cached = memo.get(k);
      if (cached !== undefined) return cached;
      if (visiting.has(k)) return 0;
      const node = byKey.get(k);
      if (!node || node.dependsOn.length === 0) {
        memo.set(k, 0);
        return 0;
      }
      visiting.add(k);
      const depth = Math.max(...node.dependsOn.map((d) => visit(d) + 1));
      visiting.delete(k);
      memo.set(k, depth);
      return depth;
    };
    return visit(key);
  }

  private computeNodeApprovalDigest(
    run: OrchestrationRunRecord,
    node: OrchestrationTaskNode,
  ): string {
    return crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          runId: run.id,
          projectId: run.projectId,
          workOrderId: run.workOrderId,
          taskKey: node.key,
          objective: node.objective,
          hasSideEffects: node.hasSideEffects,
        }),
      )
      .digest("hex");
  }

  private recomputeAggregateTelemetry(run: OrchestrationRunRecord): void {
    let knownTokens = 0;
    let hasTokens = false;
    let knownCostUsd = 0;
    let unknownCostCalls = 0;

    for (const node of run.nodes) {
      if (!node.provenance) continue;
      if (node.provenance.totalTokens !== null) {
        knownTokens += node.provenance.totalTokens;
        hasTokens = true;
      }
      if (node.provenance.costStatus === "UNKNOWN" || node.provenance.actualCostUsd === null) {
        unknownCostCalls += 1;
      } else {
        knownCostUsd += node.provenance.actualCostUsd;
      }
    }

    run.totalTokens = hasTokens ? knownTokens : null;
    run.knownCostUsd = Math.round(knownCostUsd * 1_000_000) / 1_000_000;
    run.unknownCostCalls = unknownCostCalls;
  }

  private saveCheckpoint(checkpoint: OrchestrationCheckpointRecord): void {
    if (this.repository) {
      this.repository.recordCheckpoint(checkpoint);
    } else {
      const list = this.inMemoryCheckpoints.get(checkpoint.runId) ?? [];
      list.push(checkpoint);
      this.inMemoryCheckpoints.set(checkpoint.runId, list);
    }
  }

  private persistRun(run: OrchestrationRunRecord): void {
    if (this.repository) {
      this.repository.saveOrchestrationRun(run);
    } else {
      this.inMemoryRuns.set(run.id, run);
    }
    this.eventBus?.emit("orchestration:updated", run);
  }
}
