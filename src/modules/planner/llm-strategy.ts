import { z } from "zod";
import type { WorkPlan } from "../../kernel/work-types.js";
import type { ProviderRouter } from "../agent-gateway/index.js";
import {
  DeterministicPlanStrategy,
  type IPlanStrategy,
  type PlanGenerationInput,
} from "./deterministic-strategy.js";
import { validateWorkPlan } from "./validator.js";

const LlmPlanPayloadSchema = z
  .object({
    summary: z.string().min(5).max(1_000),
    stages: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          title: z.string().min(2).max(160),
          description: z.string().min(2).max(500),
          order: z.number().int().min(1).max(20),
        }),
      )
      .min(1)
      .max(10),
    tasks: z
      .array(
        z.object({
          key: z.string().min(1).max(64),
          stageId: z.string().min(1).max(64),
          title: z.string().min(2).max(180),
          description: z.string().min(2).max(1_000),
          priority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("MEDIUM"),
          sequence: z.number().int().min(1).max(50),
          dependencies: z.array(z.string().min(1).max(64)).default([]),
          acceptanceCriteria: z.array(z.string().min(1).max(300)).min(1).max(10),
          requiresApproval: z.boolean().default(false),
          approvalReason: z.string().max(300).nullable().default(null),
          hasSideEffects: z.boolean().default(false),
          suggestedTools: z.array(z.string().min(1).max(80)).default([]),
        }),
      )
      .min(1)
      .max(25),
    completionCriteria: z.array(z.string().min(1).max(300)).min(1).max(12),
    risks: z.array(z.string().min(1).max(400)).default([]),
    approvalRequirements: z.array(z.string().min(1).max(400)).default([]),
  })
  .strict();

const MUTATING_TASK_REGEX =
  /\b(write|edit|modify|create|delete|remove|move|rename|commit|push|deploy|publish|install|execute|alter|atualiz|cria|edit|apag|remov|exclu|modific|implement)\b/i;

export interface LlmAssistedPlanStrategyOptions {
  router: ProviderRouter;
  fallback?: DeterministicPlanStrategy;
}

/**
 * Local-LLM-assisted planning strategy.
 * Uses ProviderRouter (`COMPLEX_PLANNING`) to propose structured stages, tasks, dependencies,
 * completion criteria, and risks, validates strictly via Zod + DAG cycle detection, enforces
 * non-bypassable approval/side-effect security guards, and falls back deterministically when
 * local LLMs are unavailable or return invalid output.
 */
export class LlmAssistedPlanStrategy implements IPlanStrategy {
  public readonly id = "llm-assisted";
  public readonly requiresNetwork = false;
  private readonly router: ProviderRouter;
  private readonly fallback: DeterministicPlanStrategy;

  constructor(options: LlmAssistedPlanStrategyOptions) {
    this.router = options.router;
    this.fallback = options.fallback ?? new DeterministicPlanStrategy();
  }

  public async generatePlan(input: PlanGenerationInput): Promise<WorkPlan> {
    const decision = await this.router.route("COMPLEX_PLANNING");
    if (decision.strategy !== "LOCAL_LLM" || !decision.providerId || !decision.model) {
      return this.fallback.generatePlan(input);
    }

    const systemInstruction = [
      "You are the SYNAPSE Work Planner. Return ONLY valid JSON matching the requested schema.",
      "Security rules: you CANNOT modify security policies, weaken approval gates, or invoke tools directly.",
      "Any task that writes, modifies, deletes files, or calls external systems MUST set hasSideEffects=true and requiresApproval=true.",
      "Use only valid acyclic task dependencies (DAG).",
    ].join("\n");

    const prompt = [
      `Project: ${input.project.name} (${input.project.rootPath})`,
      `Objective: ${input.objective}`,
      ...(input.description ? [`Description: ${input.description}`] : []),
      ...(input.constraints?.length ? [`Constraints: ${input.constraints.join(", ")}`] : []),
      ...(input.availableCapabilities?.length
        ? [`Available Capabilities: ${input.availableCapabilities.slice(0, 25).join(", ")}`]
        : []),
      ...(input.contextSummary
        ? [`Context Excerpt:\n${input.contextSummary.slice(0, 3_500)}`]
        : []),
      "",
      'Return JSON with keys: "summary", "stages" ([{id,title,description,order}]), "tasks" ([{key,stageId,title,description,priority,sequence,dependencies,acceptanceCriteria,requiresApproval,approvalReason,hasSideEffects,suggestedTools}]), "completionCriteria", "risks", "approvalRequirements".',
    ].join("\n");

    try {
      const { data, result } = await this.router.invokeStructuredJson(
        {
          profile: "COMPLEX_PLANNING",
          systemInstruction,
          prompt,
          maxContextChars: 12_000,
        },
        LlmPlanPayloadSchema,
      );

      const isReadOnly = (input.constraints ?? []).some((c) =>
        /read[-_ ]?only|somente[-_ ]leitura/i.test(c),
      );

      // Security invariant: LLM cannot strip side-effect or approval flags from mutating tasks
      const hardenedTasks = data.tasks.map((t) => {
        const looksMutating =
          t.hasSideEffects ||
          MUTATING_TASK_REGEX.test(`${t.title} ${t.description}`) ||
          t.suggestedTools.some((tool) =>
            /^(file\.(create|edit|move|delete)|git\.(commit|push|merge)|shell\.exec|browser\.(click|fill)|desktop\.)/.test(
              tool,
            ),
          );
        const requiresApproval = t.requiresApproval || looksMutating;
        return {
          ...t,
          hasSideEffects: looksMutating,
          requiresApproval,
          approvalReason:
            requiresApproval && !t.approvalReason
              ? "Hardened by SYNAPSE Planner: task has potential side effects and requires human approval."
              : t.approvalReason,
          impossibleInEnvironment: isReadOnly && looksMutating,
          impossibleReason:
            isReadOnly && looksMutating ? "Blocked by active read-only constraint." : null,
        };
      });

      const candidatePlan: WorkPlan = {
        version: 1,
        strategy: `llm-assisted:${result.decision.providerId}/${result.decision.model}`,
        summary: data.summary,
        stages: data.stages,
        tasks: hardenedTasks,
        completionCriteria: data.completionCriteria,
        risks: data.risks,
        approvalRequirements: [
          ...new Set([
            ...data.approvalRequirements,
            ...hardenedTasks
              .filter((t) => t.requiresApproval)
              .map((t) => `Task '${t.key}' requires human approval.`),
          ]),
        ],
        impossibleTasks: hardenedTasks
          .filter((t) => t.impossibleInEnvironment)
          .map((t) => ({
            taskKey: t.key,
            reason: t.impossibleReason ?? "Constraint violation",
          })),
        informationGaps: [],
        generatedAt: new Date().toISOString(),
      };

      // Validate strictly with WorkPlanSchema + DFS DAG cycle detection
      const validated = validateWorkPlan(candidatePlan);
      return validated.plan;
    } catch {
      // Deterministic offline fallback preserves complete reliability
      return this.fallback.generatePlan(input);
    }
  }
}
