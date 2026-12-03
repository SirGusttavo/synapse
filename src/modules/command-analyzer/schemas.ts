import { z } from "zod";
import { WorkPlanSchema } from "../planner/index.js";

export const NaturalCommandInputSchema = z
  .object({
    input: z.string().trim().min(1).max(4_000),
    projectId: z.string().trim().min(1).max(128).optional(),
    strategyId: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const NaturalCommandAnalysisSchema = z
  .object({
    id: z.string().min(1),
    rawInput: z.string().min(1),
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
    resolvedProjectId: z.string().nullable(),
    resolvedProjectName: z.string().nullable(),
    objective: z.string(),
    scope: z.enum(["read-only", "mutating", "destructive", "informational"]),
    constraints: z.array(z.string()),
    riskLevel: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]),
    risks: z.array(z.string()),
    requiredPermissions: z.array(z.string()),
    requiresApproval: z.boolean(),
    missingInformation: z.array(z.string()),
    proposedAction: z.enum([
      "ANSWER_ONLY",
      "PROPOSE_WORK_PLAN",
      "REQUEST_CLARIFICATION",
      "NAVIGATE_SETTINGS",
    ]),
    proposedPlan: WorkPlanSchema.nullable(),
    queryResponse: z.string().nullable(),
    strategy: z.string().min(1),
    analyzedAt: z.string().min(1),
  })
  .strict();

export type NaturalCommandInput = z.input<typeof NaturalCommandInputSchema>;
