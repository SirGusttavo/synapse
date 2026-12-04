import crypto from "node:crypto";
import { z } from "zod";
import type { NaturalCommandAnalysis } from "../../kernel/stage3-types.js";
import type { ProviderRouter } from "../agent-gateway/index.js";
import { redactText } from "../security/index.js";
import {
  type CommandAnalysisContext,
  DeterministicCommandAnalysisStrategy,
  type ICommandAnalysisStrategy,
} from "./analyzer.js";

const LlmCommandIntentSchema = z
  .object({
    intent: z.enum([
      "QUERY_STATUS",
      "ANALYZE_PROJECT",
      "CREATE_WORK",
      "MODIFY_WORKSPACE",
      "MANAGE_MEMORY",
      "MANAGE_PROVIDER",
      "UNKNOWN",
    ]),
    confidence: z.number().min(0).max(1),
    objective: z.string().min(2).max(1_000),
    scope: z.enum(["informational", "read-only", "mutating", "destructive"]),
    constraints: z.array(z.string().max(200)).max(10).default([]),
    riskLevel: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]),
    risks: z.array(z.string().max(300)).max(10).default([]),
    requiredPermissions: z.array(z.string().max(120)).max(10).default([]),
    missingInformation: z.array(z.string().max(300)).max(10).default([]),
    proposedAction: z.enum([
      "ANSWER_ONLY",
      "PROPOSE_WORK_PLAN",
      "REQUEST_CLARIFICATION",
      "NAVIGATE_SETTINGS",
    ]),
    queryResponse: z.string().max(4_000).nullable().default(null),
  })
  .strict();

const DESTRUCTIVE_GUARD =
  /\b(delete|deletar|apagar|remover|excluir|reset|drop|force|push|deploy|publish|publicar|wipe)\b/i;

export interface LlmAssistedCommandStrategyOptions {
  router: ProviderRouter;
  fallback?: DeterministicCommandAnalysisStrategy;
}

/**
 * Local-LLM-assisted Command Analyzer strategy:
 * USER REQUEST -> PROJECT RESOLUTION -> CONTEXT RETRIEVAL (ContextBridge) -> LLM ANALYSIS ->
 * STRUCTURED INTENT -> ZOD VALIDATION -> RISK ESCALATION -> PLAN PROPOSAL -> APPROVAL -> WORK ENGINE.
 * Never executes tools directly and falls back cleanly to DeterministicCommandAnalysisStrategy.
 */
export class LlmAssistedCommandAnalysisStrategy implements ICommandAnalysisStrategy {
  public readonly id = "llm-assisted-nl";
  public readonly requiresNetwork = false;
  private readonly router: ProviderRouter;
  private readonly fallback: DeterministicCommandAnalysisStrategy;

  constructor(options: LlmAssistedCommandStrategyOptions) {
    this.router = options.router;
    this.fallback = options.fallback ?? new DeterministicCommandAnalysisStrategy();
  }

  public async analyze(context: CommandAnalysisContext): Promise<NaturalCommandAnalysis> {
    const baseline = await this.fallback.analyze(context);
    const decision = await this.router.route("CLASSIFICATION");
    if (decision.strategy !== "LOCAL_LLM" || !decision.providerId || !decision.model) {
      return baseline;
    }

    const resolvedProject = baseline.resolvedProjectId
      ? (context.projects.find((p) => p.id === baseline.resolvedProjectId) ?? null)
      : null;

    const ctxSummary = resolvedProject
      ? context.contextBridge.buildContext({
          projectId: resolvedProject.id,
          query: context.input,
          maxChars: 3_000,
        }).systemInstruction
      : `Registered projects: ${context.projects.map((p) => `${p.name} (${p.id})`).join(", ") || "none"}`;

    const systemInstruction = [
      "You are the SYNAPSE Command Analyzer. Classify the user request into structured JSON.",
      "You NEVER execute tools directly. All mutating or destructive requests require explicit human approval.",
      "Do NOT invent files, statuses, or completed actions not grounded in the provided context.",
    ].join("\n");

    const prompt = [
      `User Request: ${redactText(context.input)}`,
      `Resolved Project: ${resolvedProject ? `${resolvedProject.name} (${resolvedProject.id})` : "none"}`,
      `Grounded Context:\n${ctxSummary}`,
      "",
      'Return JSON with keys: "intent", "confidence", "objective", "scope", "constraints", "riskLevel", "risks", "requiredPermissions", "missingInformation", "proposedAction", "queryResponse".',
    ].join("\n");

    try {
      const { data, result } = await this.router.invokeStructuredJson(
        {
          profile: "CLASSIFICATION",
          systemInstruction,
          prompt,
          maxContextChars: 8_000,
        },
        LlmCommandIntentSchema,
      );

      // Security invariant: never downgrade risk below deterministic safety guard
      const hasDestructiveWords = DESTRUCTIVE_GUARD.test(context.input);
      const effectiveRisk = hasDestructiveWords
        ? "CRITICAL"
        : data.scope === "destructive"
          ? "CRITICAL"
          : data.scope === "mutating" && data.riskLevel === "LOW"
            ? "HIGH"
            : data.riskLevel;

      const requiresApproval =
        data.proposedAction === "PROPOSE_WORK_PLAN" ||
        data.scope === "mutating" ||
        data.scope === "destructive" ||
        hasDestructiveWords;

      let proposedPlan = baseline.proposedPlan;
      let effectiveAction = data.proposedAction;
      const missingInfo = [...data.missingInformation];

      if (effectiveAction === "PROPOSE_WORK_PLAN") {
        if (!resolvedProject) {
          effectiveAction = "REQUEST_CLARIFICATION";
          if (missingInfo.length === 0) {
            missingInfo.push("Selecione ou registre um projeto alvo antes de gerar o WorkPlan.");
          }
          proposedPlan = null;
        } else {
          const validatedPlan = await context.planner.createPlan({
            project: resolvedProject,
            objective: data.objective,
            contextSummary: ctxSummary,
            constraints: data.constraints,
            availableCapabilities: context.availableCapabilities,
          });
          proposedPlan = validatedPlan.plan;
        }
      }

      return {
        id: crypto.randomUUID(),
        rawInput: redactText(context.input.trim()),
        intent: data.intent,
        confidence: data.confidence,
        resolvedProjectId: resolvedProject?.id ?? null,
        resolvedProjectName: resolvedProject?.name ?? null,
        objective: redactText(data.objective),
        scope: hasDestructiveWords ? "destructive" : data.scope,
        constraints: data.constraints,
        riskLevel: effectiveRisk,
        risks: [...new Set([...data.risks, ...baseline.risks])],
        requiredPermissions: [
          ...new Set([...data.requiredPermissions, ...baseline.requiredPermissions]),
        ],
        requiresApproval,
        missingInformation: missingInfo,
        proposedAction: effectiveAction,
        proposedPlan,
        queryResponse: data.queryResponse ? redactText(data.queryResponse) : baseline.queryResponse,
        strategy: `llm-assisted:${result.decision.providerId}/${result.decision.model}`,
        analyzedAt: new Date().toISOString(),
      };
    } catch {
      return baseline;
    }
  }
}
