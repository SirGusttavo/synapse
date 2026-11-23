import { z } from "zod";

export const WorkPrioritySchema = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

export const PlannedStageSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(160),
    description: z.string().max(1000),
    order: z.number().int().min(1),
  })
  .strict();

export const PlannedTaskSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, "Task key must use only alphanumeric, '.', '_' or '-'"),
    stageId: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(2000),
    priority: WorkPrioritySchema,
    sequence: z.number().int().min(1),
    dependencies: z.array(z.string().trim().min(1).max(64)).max(32),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(300)).min(1).max(16),
    requiresApproval: z.boolean(),
    approvalReason: z.string().max(300).nullable().optional(),
    hasSideEffects: z.boolean(),
    impossibleInEnvironment: z.boolean().optional(),
    impossibleReason: z.string().max(400).nullable().optional(),
    needsMoreInfo: z.boolean().optional(),
    missingInfoQuestions: z.array(z.string().trim().min(1).max(300)).max(10).optional(),
    suggestedTools: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  })
  .strict();

export const WorkPlanSchema = z
  .object({
    version: z.number().int().min(1),
    strategy: z.string().trim().min(1).max(64),
    summary: z.string().trim().min(1).max(1000),
    stages: z.array(PlannedStageSchema).min(1).max(20),
    tasks: z.array(PlannedTaskSchema).min(1).max(100),
    completionCriteria: z.array(z.string().trim().min(1).max(300)).min(1).max(20),
    risks: z.array(z.string().trim().min(1).max(400)).max(30),
    approvalRequirements: z.array(z.string().trim().min(1).max(400)).max(30),
    impossibleTasks: z
      .array(
        z
          .object({
            taskKey: z.string().trim().min(1).max(64),
            reason: z.string().trim().min(1).max(400),
          })
          .strict(),
      )
      .max(30),
    informationGaps: z
      .array(
        z
          .object({
            taskKey: z.string().trim().min(1).max(64),
            questions: z.array(z.string().trim().min(1).max(300)).min(1).max(10),
          })
          .strict(),
      )
      .max(30),
    generatedAt: z.string().trim().min(1),
  })
  .strict();
