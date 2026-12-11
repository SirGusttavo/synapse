import crypto from "node:crypto";
import { PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type {
  AgentProfileRecord,
  ExecutionBudgetConfig,
  OrchestrationHandoffRecord,
  OrchestrationNodeProvenance,
  OrchestrationTaskNode,
  RoutingMode,
  TaskComplexityLevel,
} from "../../kernel/index.js";
import type { AiExecutionEngine, AiExecutionResult } from "../ai-intelligence/index.js";
import type { AuditService } from "../audit/index.js";
import type { ActorRegistry } from "../handoff-ledger/index.js";
import { redactText, scanForPromptInjection } from "../security/index.js";
import type { AgentRegistry } from "./agent-registry.js";
import type { ControlledSharedContextBuilder } from "./shared-context.js";

export interface GovernedAgentTaskInput {
  runId: string;
  correlationId: string;
  projectId: string;
  workOrderId: string;
  workId?: string | null;
  node: OrchestrationTaskNode;
  upstreamNodes: readonly OrchestrationTaskNode[];
  handoffDepth: number;
  routingModeOverride?: RoutingMode;
  complexity?: TaskComplexityLevel;
  preferredProviderId?: string;
  preferredModelId?: string;
  manualProviderId?: string;
  manualModelId?: string;
  budget?: ExecutionBudgetConfig;
  projectSummary?: string;
  signal?: AbortSignal;
}

export interface GovernedAgentTaskOutput {
  agent: AgentProfileRecord;
  outputText: string;
  summary: string;
  contentDigest: string;
  provenance: OrchestrationNodeProvenance;
  handoffs: OrchestrationHandoffRecord[];
  execution: AiExecutionResult;
}

export interface GovernedAgentRuntimeOptions {
  agentRegistry: AgentRegistry;
  actorRegistry: ActorRegistry;
  aiExecutionEngine: AiExecutionEngine;
  contextBuilder: ControlledSharedContextBuilder;
  auditService?: AuditService;
}

/**
 * Executes a single specialized agent task strictly through ActorRegistry verification,
 * ControlledSharedContextBuilder, AiExecutionEngine (ModelRouter + ResourceManager +
 * AgentGateway), PromptInjectionGuard, and AuditService.
 *
 * Agents CANNOT bypass ModelRouter, ResourceManager, or ActorRegistry.
 */
export class GovernedAgentRuntime {
  private readonly agentRegistry: AgentRegistry;
  private readonly actorRegistry: ActorRegistry;
  private readonly aiExecutionEngine: AiExecutionEngine;
  private readonly contextBuilder: ControlledSharedContextBuilder;
  private readonly auditService?: AuditService;

  constructor(options: GovernedAgentRuntimeOptions) {
    this.agentRegistry = options.agentRegistry;
    this.actorRegistry = options.actorRegistry;
    this.aiExecutionEngine = options.aiExecutionEngine;
    this.contextBuilder = options.contextBuilder;
    this.auditService = options.auditService;
  }

  public async executeAgentTask(input: GovernedAgentTaskInput): Promise<GovernedAgentTaskOutput> {
    const agent = this.agentRegistry.getAgent(input.node.assignedAgentId);
    if (!agent) {
      throw new ValidationError(`Assigned agent '${input.node.assignedAgentId}' is not registered`);
    }
    if (agent.status !== "ACTIVE") {
      throw new PolicyDeniedError(
        `Agent '${agent.id}' cannot execute while status is '${agent.status}'`,
        { details: { agentId: agent.id, status: agent.status } },
      );
    }

    // 1. Server-side actor verification (revocation/expiry/anti-HUMAN-impersonation + live scope re-verification)
    const principal = this.actorRegistry.resolveVerifiedPrincipal(agent.actorId);
    if (principal.actorKind === "HUMAN") {
      throw new PolicyDeniedError(
        `Automated agent '${agent.id}' is prohibited from executing as HUMAN principal`,
        { details: { agentId: agent.id, actorId: principal.actorId } },
      );
    }
    const liveScopeSet = new Set<string>(principal.scopes);
    for (const requiredScope of agent.allowedScopes) {
      if (!liveScopeSet.has(requiredScope)) {
        throw new PolicyDeniedError(
          `Agent '${agent.id}' requires scope '${requiredScope}' which is no longer held by principal '${principal.actorId}'`,
          { details: { agentId: agent.id, actorId: principal.actorId, scope: requiredScope } },
        );
      }
    }

    // 2. Build bounded, redacted, injection-scanned shared context
    const ctx = await this.contextBuilder.buildForAgent({
      runId: input.runId,
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      workId: input.workId,
      agent,
      node: input.node,
      upstreamNodes: input.upstreamNodes,
      handoffDepth: input.handoffDepth,
      projectSummary: input.projectSummary,
    });

    // 3. Enforce agent execution limits merged conservatively with caller budget
    const mergedBudget: ExecutionBudgetConfig = {
      maxTokensPerExecution:
        input.budget?.maxTokensPerExecution !== undefined
          ? Math.min(input.budget.maxTokensPerExecution, agent.executionLimits.maxTokens)
          : agent.executionLimits.maxTokens,
      maxCostUsdPerExecution: input.budget?.maxCostUsdPerExecution,
      maxProviderRequestsPerMinute: input.budget?.maxProviderRequestsPerMinute,
      maxConcurrentAiCalls: input.budget?.maxConcurrentAiCalls,
    };

    const effectiveRoutingMode = input.routingModeOverride ?? agent.modelPreferences.routingMode;

    // 4. Execute through unified AiExecutionEngine (NEVER bypassing ModelRouter/ResourceManager)
    const execution = await this.aiExecutionEngine.execute({
      correlationId: input.correlationId,
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      workId: input.workId ?? undefined,
      taskId: input.node.key,
      agentId: agent.id,
      actorId: principal.actorId,
      profile: input.node.profile ?? agent.modelPreferences.preferredProfile,
      routingMode: effectiveRoutingMode,
      complexity: input.complexity,
      preferredProviderId: input.preferredProviderId ?? agent.modelPreferences.preferredProviderId,
      preferredModelId: input.preferredModelId ?? agent.modelPreferences.preferredModelId,
      manualProviderId: input.manualProviderId,
      manualModelId: input.manualModelId,
      requireToolCalling: agent.modelPreferences.requireToolCalling,
      requireStructuredOutput: agent.modelPreferences.requireStructuredOutput,
      systemInstruction: ctx.systemInstruction,
      prompt: ctx.userPrompt,
      timeoutMs: agent.executionLimits.maxDurationMs,
      budget: mergedBudget,
      signal: input.signal,
    });

    // 5. Redact and scan agent output (results from agents are untrusted until validated)
    const redactedOutput = redactText(execution.response.outputText).trim();
    const outputScan = scanForPromptInjection(redactedOutput);
    const summary = redactedOutput
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 3)
      .join(" ")
      .slice(0, 400);
    const contentDigest = crypto.createHash("sha256").update(redactedOutput, "utf8").digest("hex");

    const provenance: OrchestrationNodeProvenance = {
      requestId: execution.requestId,
      providerId: execution.providerId,
      modelId: execution.modelId,
      routingMode: execution.routingDecision.mode,
      untrusted: true,
      validated: !outputScan.detected,
      injectionWarnings: outputScan.patterns,
      costStatus: execution.accounting.costStatus,
      totalTokens: execution.accounting.totalTokens,
      actualCostUsd: execution.accounting.actualCostUsd,
      durationMs: execution.durationMs,
    };

    this.auditService?.record({
      taskId: `agent-${execution.requestId.slice(0, 12)}`,
      actor: principal.actorId,
      operation: `agent.execute:${agent.role}:${input.node.key}`,
      category: "system",
      workingDirectory: ".",
      policyLevel: "AUTO",
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      status: "COMPLETED",
      exitCode: 0,
      durationMs: execution.durationMs,
      input: {
        runId: input.runId,
        correlationId: input.correlationId,
        projectId: input.projectId,
        workOrderId: input.workOrderId,
        agentId: agent.id,
        role: agent.role,
        taskKey: input.node.key,
        requestId: execution.requestId,
        providerId: execution.providerId,
        modelId: execution.modelId,
        routingMode: execution.routingDecision.mode,
        contentDigest: contentDigest.slice(0, 16),
        injectionWarnings: outputScan.patterns,
        handoffCount: ctx.handoffs.length,
        blockedUpstreamInjections: ctx.blockedInjections.length,
      },
    });

    return {
      agent,
      outputText: redactedOutput,
      summary: summary || `[${agent.role}] Completed ${input.node.key}`,
      contentDigest,
      provenance,
      handoffs: ctx.handoffs,
      execution,
    };
  }
}
