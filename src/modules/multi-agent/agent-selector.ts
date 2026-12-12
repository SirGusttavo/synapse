import type {
  ActorScope,
  AgentProfileRecord,
  AgentRole,
  BenchmarkCategory,
  IntelligentAgentAssignmentResult,
  IntelligentAgentCandidateScore,
  IntelligentAgentSelectionInput,
} from "../../kernel/index.js";
import type { ModelIntelligenceService, ModelRouter } from "../ai-intelligence/index.js";
import type { ActorRegistry } from "../handoff-ledger/actor-registry.js";
import type { AgentRegistry } from "./agent-registry.js";

export interface IntelligentAgentSelectorOptions {
  agentRegistry: AgentRegistry;
  actorRegistry: ActorRegistry;
  modelRouter: ModelRouter;
  modelIntelligence?: ModelIntelligenceService;
}

function defaultCategoryForRole(role: AgentRole): BenchmarkCategory {
  switch (role) {
    case "DEVELOPER":
      return "CODING";
    case "ARCHITECT":
      return "REASONING";
    case "RESEARCHER":
      return "KNOWLEDGE";
    case "ANALYST":
      return "STRUCTURED_OUTPUT";
    case "REVIEWER":
      return "SECURITY";
    default:
      return "AGENTIC";
  }
}

/**
 * Stage 8.2 Foundation — Intelligent Agent Assignment Selector.
 *
 * Ranks eligible agents deterministically using:
 * 1. Server-verified identity & scope/permission compliance via ActorRegistry
 *    (strictly read-only over permissions — an agent can NEVER elevate privileges).
 * 2. Role, capability, and context-requirement matching.
 * 3. Live model compatibility & availability via ModelRouter.
 * 4. Confidence-gated longitudinal performance history via ModelIntelligenceService.
 */
export class IntelligentAgentSelector {
  private readonly agentRegistry: AgentRegistry;
  private readonly actorRegistry: ActorRegistry;
  private readonly modelRouter: ModelRouter;
  private readonly modelIntelligence?: ModelIntelligenceService;

  constructor(options: IntelligentAgentSelectorOptions) {
    this.agentRegistry = options.agentRegistry;
    this.actorRegistry = options.actorRegistry;
    this.modelRouter = options.modelRouter;
    this.modelIntelligence = options.modelIntelligence;
  }

  public selectAgent(input: IntelligentAgentSelectionInput): IntelligentAgentAssignmentResult {
    const allAgents = this.agentRegistry.listAgents();
    const excludeSet = new Set(input.excludeAgentIds ?? []);
    const category = input.benchmarkCategory ?? defaultCategoryForRole(input.requiredRole);
    const requiredCapabilities = input.requiredCapabilities ?? [];
    const requiredScopes = input.requiredScopes ?? [];

    const candidates: IntelligentAgentCandidateScore[] = [];

    for (const agent of allAgents) {
      candidates.push(
        this.evaluateCandidate(agent, {
          requiredRole: input.requiredRole,
          requiredCapabilities,
          requiredScopes,
          category,
          routingMode: input.routingMode,
          preferLowLatency: input.preferLowLatency === true,
          preferLowCost: input.preferLowCost === true,
          requireKnowledgeContext: input.requireKnowledgeContext === true,
          requireProjectMemories: input.requireProjectMemories === true,
          excluded: excludeSet.has(agent.id),
        }),
      );
    }

    const eligible = candidates
      .filter((c) => c.eligible)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.agentId.localeCompare(b.agentId);
      });

    const winner = eligible[0];
    return {
      selectedAgentId: winner?.agentId ?? null,
      requiredRole: input.requiredRole,
      reason: winner
        ? `Selected '${winner.agentId}' for role=${input.requiredRole} (score=${winner.score}; ${winner.reasons.join("; ")})`
        : `No eligible verified agent satisfied role=${input.requiredRole}, capabilities, scopes, and model availability`,
      candidates: candidates.sort((a, b) => {
        if (a.eligible !== b.eligible) return Number(b.eligible) - Number(a.eligible);
        if (b.score !== a.score) return b.score - a.score;
        return a.agentId.localeCompare(b.agentId);
      }),
    };
  }

  private evaluateCandidate(
    agent: AgentProfileRecord,
    criteria: {
      requiredRole: AgentRole;
      requiredCapabilities: readonly string[];
      requiredScopes: readonly string[];
      category: BenchmarkCategory;
      routingMode?: IntelligentAgentSelectionInput["routingMode"];
      preferLowLatency: boolean;
      preferLowCost: boolean;
      requireKnowledgeContext: boolean;
      requireProjectMemories: boolean;
      excluded: boolean;
    },
  ): IntelligentAgentCandidateScore {
    const reasons: string[] = [];

    if (criteria.excluded) {
      return this.disqualified(agent, "excluded_by_caller", null);
    }
    if (agent.status !== "ACTIVE") {
      return this.disqualified(agent, `agent_status_${agent.status.toLowerCase()}`, null);
    }
    if (agent.role !== criteria.requiredRole) {
      return this.disqualified(
        agent,
        `role_mismatch(${agent.role}!=${criteria.requiredRole})`,
        null,
      );
    }

    // 1. Server-side ActorRegistry verification (NEVER allows privilege escalation or revoked actors)
    let verifiedActorKind: string | null = null;
    try {
      const principal = this.actorRegistry.resolveVerifiedPrincipal(agent.actorId);
      verifiedActorKind = principal.actorKind;
      if (principal.actorKind === "HUMAN") {
        return this.disqualified(agent, "human_principal_disallowed_for_agent", verifiedActorKind);
      }
      if (agent.role === "REVIEWER" && principal.actorKind !== "REVIEWER_AGENT") {
        return this.disqualified(agent, "reviewer_requires_reviewer_agent_kind", verifiedActorKind);
      }
      for (const scope of criteria.requiredScopes) {
        if (
          !agent.allowedScopes.includes(scope) ||
          !principal.scopes.includes(scope as ActorScope)
        ) {
          return this.disqualified(agent, `missing_verified_scope(${scope})`, verifiedActorKind);
        }
      }
    } catch {
      return this.disqualified(agent, "actor_principal_unverified_or_revoked", null);
    }

    // 2. Capability & context requirements check
    const matchedCapabilities: string[] = [];
    for (const cap of criteria.requiredCapabilities) {
      if (!agent.capabilities.includes(cap)) {
        return this.disqualified(agent, `missing_capability(${cap})`, verifiedActorKind);
      }
      matchedCapabilities.push(cap);
    }
    if (criteria.requireKnowledgeContext && !agent.contextRequirements.includeKnowledge) {
      return this.disqualified(agent, "missing_knowledge_context_permission", verifiedActorKind);
    }
    if (criteria.requireProjectMemories && !agent.contextRequirements.includeProjectMemories) {
      return this.disqualified(agent, "missing_project_memory_permission", verifiedActorKind);
    }

    // 3. Model availability & compatibility check via ModelRouter
    const route = this.modelRouter.route(
      {
        mode: criteria.routingMode ?? agent.modelPreferences.routingMode,
        profile: agent.modelPreferences.preferredProfile,
        preferredProviderId: agent.modelPreferences.preferredProviderId,
        preferredModelId: agent.modelPreferences.preferredModelId,
        requireToolCalling: agent.modelPreferences.requireToolCalling,
        requireStructuredOutput: agent.modelPreferences.requireStructuredOutput,
      },
      { emitEvent: false },
    );

    if (!route.selected || !route.providerId || !route.modelId) {
      return this.disqualified(agent, "no_compatible_available_model", verifiedActorKind);
    }

    let score = 50;
    reasons.push(`model=${route.providerId}/${route.modelId}`);

    if (matchedCapabilities.length > 0) {
      score += matchedCapabilities.length * 5;
      reasons.push(`capabilities=${matchedCapabilities.length}`);
    }

    if (criteria.preferLowCost) {
      if (route.costStatus === "FREE_LOCAL") {
        score += 15;
        reasons.push("free_local_cost_bonus");
      } else if (route.costStatus === "KNOWN" && route.estimatedCostUsd !== null) {
        score += Math.max(0, 10 - route.estimatedCostUsd * 500);
      } else {
        score -= 5;
      }
    }

    // 4. Longitudinal performance history via ModelIntelligenceService
    let historicalCategoryScore: number | null = null;
    let historicalConfidence: IntelligentAgentCandidateScore["historicalConfidence"] = null;
    let estimatedLatencyMs: number | null = null;

    if (this.modelIntelligence) {
      const signal = this.modelIntelligence.getAdaptiveRoutingSignal(
        route.providerId,
        route.modelId,
        criteria.category,
      );
      if (signal) {
        historicalCategoryScore = signal.averageScore;
        historicalConfidence = signal.confidence;
        estimatedLatencyMs = signal.averageLatencyMs;
        score += signal.routingBonus;
        reasons.push(
          `history(${criteria.category}:score=${signal.averageScore},n=${signal.sampleCount},conf=${signal.confidence})`,
        );
        if (criteria.preferLowLatency && signal.averageLatencyMs > 0) {
          score += Math.max(0, 10 - Math.min(10, signal.averageLatencyMs / 300));
        }
      }
    }

    return {
      agentId: agent.id,
      role: agent.role,
      eligible: true,
      disqualificationReason: null,
      score: Math.round(score * 100) / 100,
      matchedCapabilities,
      verifiedActorKind,
      historicalCategoryScore,
      historicalConfidence,
      estimatedLatencyMs,
      reasons,
    };
  }

  private disqualified(
    agent: AgentProfileRecord,
    reason: string,
    verifiedActorKind: string | null,
  ): IntelligentAgentCandidateScore {
    return {
      agentId: agent.id,
      role: agent.role,
      eligible: false,
      disqualificationReason: reason,
      score: -1,
      matchedCapabilities: [],
      verifiedActorKind,
      historicalCategoryScore: null,
      historicalConfidence: null,
      estimatedLatencyMs: null,
      reasons: [reason],
    };
  }
}
