import crypto from "node:crypto";
import { z } from "zod";
import { ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  LongTermGoalMilestone,
  LongTermGoalRecord,
  LongTermGoalStatus,
} from "../../kernel/stage5-types.js";
import type { SqliteIntelligenceRepository } from "../../storage/index.js";
import { redactText } from "../security/index.js";

export const CreateLongTermGoalSchema = z
  .object({
    title: z.string().trim().min(3).max(180),
    description: z.string().trim().min(3).max(1_500),
    category: z
      .enum(["CAREER", "ENGINEERING", "LEARNING", "PROJECT", "RESEARCH"])
      .default("LEARNING"),
    priority: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("MEDIUM"),
    projectIds: z.array(z.string().min(1)).default([]),
    learningGoalIds: z.array(z.string().min(1)).default([]),
    workIds: z.array(z.string().min(1)).default([]),
    targetDate: z.string().nullable().optional(),
    milestones: z.array(z.string().trim().min(2).max(200)).max(20).default([]),
  })
  .strict();

export type CreateLongTermGoalInput = z.input<typeof CreateLongTermGoalSchema>;

/**
 * Long-term Goal Manager connecting strategic user objectives to projects, learning goals,
 * work items, and evidence-backed milestones.
 */
export class GoalManager {
  constructor(
    private readonly repository: SqliteIntelligenceRepository,
    private readonly eventBus?: SynapseEventBus,
  ) {}

  public createGoal(raw: CreateLongTermGoalInput): LongTermGoalRecord {
    const parsed = CreateLongTermGoalSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError("Invalid long-term goal input", {
        details: { issues: parsed.error.issues },
      });
    }
    const d = parsed.data;
    const now = new Date().toISOString();
    const milestones: LongTermGoalMilestone[] = d.milestones.map((title) => ({
      id: crypto.randomUUID(),
      title: redactText(title),
      completed: false,
      evidence: null,
    }));

    const goal: LongTermGoalRecord = {
      id: crypto.randomUUID(),
      title: redactText(d.title),
      description: redactText(d.description),
      category: d.category,
      status: "ACTIVE",
      priority: d.priority,
      projectIds: [...new Set(d.projectIds)],
      learningGoalIds: [...new Set(d.learningGoalIds)],
      workIds: [...new Set(d.workIds)],
      targetDate: d.targetDate ?? null,
      progressPercent: 0,
      milestones,
      createdAt: now,
      updatedAt: now,
    };
    this.repository.upsertLongTermGoal(goal);
    this.eventBus?.emit("goal:updated", goal);
    return goal;
  }

  public listGoals(status?: LongTermGoalStatus): LongTermGoalRecord[] {
    return this.repository.listLongTermGoals(status);
  }

  public getGoalOrThrow(id: string): LongTermGoalRecord {
    const found = this.repository.findLongTermGoal(id);
    if (!found) {
      throw new ValidationError(`Long-term goal '${id}' not found`);
    }
    return found;
  }

  public linkEntities(
    goalId: string,
    links: { projectId?: string; learningGoalId?: string; workId?: string },
  ): LongTermGoalRecord {
    const goal = this.getGoalOrThrow(goalId);
    if (links.projectId && !goal.projectIds.includes(links.projectId)) {
      goal.projectIds.push(links.projectId);
    }
    if (links.learningGoalId && !goal.learningGoalIds.includes(links.learningGoalId)) {
      goal.learningGoalIds.push(links.learningGoalId);
    }
    if (links.workId && !goal.workIds.includes(links.workId)) {
      goal.workIds.push(links.workId);
    }
    goal.updatedAt = new Date().toISOString();
    this.repository.upsertLongTermGoal(goal);
    this.eventBus?.emit("goal:updated", goal);
    return goal;
  }

  public completeMilestone(
    goalId: string,
    milestoneId: string,
    evidence: string,
  ): LongTermGoalRecord {
    const goal = this.getGoalOrThrow(goalId);
    const ms = goal.milestones.find((m) => m.id === milestoneId);
    if (!ms) {
      throw new ValidationError(`Milestone '${milestoneId}' not found on goal '${goalId}'`);
    }
    ms.completed = true;
    ms.evidence = redactText(evidence.trim() || "Verified completion");
    const done = goal.milestones.filter((m) => m.completed).length;
    goal.progressPercent =
      goal.milestones.length > 0 ? Math.round((done / goal.milestones.length) * 100) : 0;
    if (goal.milestones.length > 0 && done === goal.milestones.length) {
      goal.status = "COMPLETED";
    }
    goal.updatedAt = new Date().toISOString();
    this.repository.upsertLongTermGoal(goal);
    this.eventBus?.emit("goal:updated", goal);
    return goal;
  }
}
