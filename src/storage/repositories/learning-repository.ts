import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  CompetencyStatus,
  ExerciseKind,
  ExerciseSubmissionRecord,
  LearningAdaptationRecord,
  LearningGoalRecord,
  LearningProgressRecord,
  StudyExerciseRecord,
  StudyModuleRecord,
  StudyPlanRecord,
} from "../../kernel/stage4-types.js";
import { isSqliteBusyError } from "../database.js";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function wrapDbError(op: string, cause: unknown): never {
  throw new StorageError(
    isSqliteBusyError(cause)
      ? `SQLite busy while executing ${op}`
      : `Storage failure during ${op}: ${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

interface GoalRow {
  id: string;
  title: string;
  description: string;
  current_level: string;
  target_level: string;
  deadline: string | null;
  weekly_hours: number;
  priority: string;
  success_criteria_json: string;
  topic_ids_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function mapGoal(r: GoalRow): LearningGoalRecord {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    currentLevel: r.current_level as LearningGoalRecord["currentLevel"],
    targetLevel: r.target_level as LearningGoalRecord["targetLevel"],
    deadline: r.deadline,
    weeklyHours: r.weekly_hours,
    priority: r.priority as LearningGoalRecord["priority"],
    successCriteria: parseJson<string[]>(r.success_criteria_json, []),
    topicIds: parseJson<string[]>(r.topic_ids_json, []),
    status: r.status as LearningGoalRecord["status"],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface ModuleRow {
  id: string;
  plan_id: string;
  sequence: number;
  title: string;
  objectives_json: string;
  prerequisites_json: string;
  estimated_hours: number;
  deliverables_json: string;
  evaluation_criteria_json: string;
  knowledge_item_ids_json: string;
  status: string;
}

function mapModule(r: ModuleRow): StudyModuleRecord {
  return {
    id: r.id,
    planId: r.plan_id,
    sequence: r.sequence,
    title: r.title,
    objectives: parseJson<string[]>(r.objectives_json, []),
    prerequisites: parseJson<string[]>(r.prerequisites_json, []),
    estimatedHours: r.estimated_hours,
    isEstimate: true,
    deliverables: parseJson<string[]>(r.deliverables_json, []),
    evaluationCriteria: parseJson<string[]>(r.evaluation_criteria_json, []),
    knowledgeItemIds: parseJson<string[]>(r.knowledge_item_ids_json, []),
    status: r.status as StudyModuleRecord["status"],
  };
}

interface ExerciseRow {
  id: string;
  goal_id: string;
  module_id: string;
  knowledge_item_id: string | null;
  kind: string;
  difficulty: string;
  prompt: string;
  expected_keywords_json: string;
  rubric_json: string;
  reference_solution: string;
  status: string;
  created_at: string;
}

function mapExercise(r: ExerciseRow): StudyExerciseRecord {
  return {
    id: r.id,
    goalId: r.goal_id,
    moduleId: r.module_id,
    knowledgeItemId: r.knowledge_item_id,
    kind: r.kind as ExerciseKind,
    difficulty: r.difficulty as StudyExerciseRecord["difficulty"],
    prompt: r.prompt,
    expectedKeywords: parseJson<string[]>(r.expected_keywords_json, []),
    rubric: parseJson<string[]>(r.rubric_json, []),
    referenceSolution: r.reference_solution,
    status: r.status as StudyExerciseRecord["status"],
    createdAt: r.created_at,
  };
}

export class SqliteLearningRepository {
  constructor(private readonly db: DatabaseSync) {}

  public saveGoal(goal: LearningGoalRecord): LearningGoalRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO learning_goals (
            id, title, description, current_level, target_level, deadline,
            weekly_hours, priority, success_criteria_json, topic_ids_json,
            status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            description = excluded.description,
            current_level = excluded.current_level,
            target_level = excluded.target_level,
            deadline = excluded.deadline,
            weekly_hours = excluded.weekly_hours,
            priority = excluded.priority,
            success_criteria_json = excluded.success_criteria_json,
            topic_ids_json = excluded.topic_ids_json,
            status = excluded.status,
            updated_at = excluded.updated_at`,
        )
        .run(
          goal.id,
          goal.title,
          goal.description,
          goal.currentLevel,
          goal.targetLevel,
          goal.deadline,
          goal.weeklyHours,
          goal.priority,
          JSON.stringify(goal.successCriteria),
          JSON.stringify(goal.topicIds),
          goal.status,
          goal.createdAt,
          goal.updatedAt,
        );
      return goal;
    } catch (err) {
      wrapDbError("learning.saveGoal", err);
    }
  }

  public findGoalById(id: string): LearningGoalRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM learning_goals WHERE id = ?").get(id) as
        | GoalRow
        | undefined;
      return row ? mapGoal(row) : null;
    } catch (err) {
      wrapDbError("learning.findGoalById", err);
    }
  }

  public listGoals(status?: LearningGoalRecord["status"]): LearningGoalRecord[] {
    try {
      const rows = status
        ? (this.db
            .prepare("SELECT * FROM learning_goals WHERE status = ? ORDER BY created_at DESC")
            .all(status) as unknown as GoalRow[])
        : (this.db
            .prepare("SELECT * FROM learning_goals ORDER BY created_at DESC")
            .all() as unknown as GoalRow[]);
      return rows.map(mapGoal);
    } catch (err) {
      wrapDbError("learning.listGoals", err);
    }
  }

  public savePlan(plan: StudyPlanRecord): StudyPlanRecord {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare(
            `INSERT INTO study_plans (
              id, goal_id, version, title, summary, total_estimated_hours,
              estimate_disclaimer, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              version = excluded.version,
              title = excluded.title,
              summary = excluded.summary,
              total_estimated_hours = excluded.total_estimated_hours,
              estimate_disclaimer = excluded.estimate_disclaimer,
              updated_at = excluded.updated_at`,
          )
          .run(
            plan.id,
            plan.goalId,
            plan.version,
            plan.title,
            plan.summary,
            plan.totalEstimatedHours,
            plan.estimateDisclaimer,
            plan.createdAt,
            plan.updatedAt,
          );

        for (const mod of plan.modules) {
          this.db
            .prepare(
              `INSERT INTO study_modules (
                id, plan_id, sequence, title, objectives_json, prerequisites_json,
                estimated_hours, deliverables_json, evaluation_criteria_json,
                knowledge_item_ids_json, status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                sequence = excluded.sequence,
                title = excluded.title,
                objectives_json = excluded.objectives_json,
                prerequisites_json = excluded.prerequisites_json,
                estimated_hours = excluded.estimated_hours,
                deliverables_json = excluded.deliverables_json,
                evaluation_criteria_json = excluded.evaluation_criteria_json,
                knowledge_item_ids_json = excluded.knowledge_item_ids_json,
                status = excluded.status`,
            )
            .run(
              mod.id,
              plan.id,
              mod.sequence,
              mod.title,
              JSON.stringify(mod.objectives),
              JSON.stringify(mod.prerequisites),
              mod.estimatedHours,
              JSON.stringify(mod.deliverables),
              JSON.stringify(mod.evaluationCriteria),
              JSON.stringify(mod.knowledgeItemIds),
              mod.status,
            );
        }

        this.db.exec("COMMIT");
        return plan;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      wrapDbError("learning.savePlan", err);
    }
  }

  public getLatestPlanByGoal(goalId: string): StudyPlanRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM study_plans WHERE goal_id = ? ORDER BY version DESC LIMIT 1")
        .get(goalId) as
        | {
            id: string;
            goal_id: string;
            version: number;
            title: string;
            summary: string;
            total_estimated_hours: number;
            estimate_disclaimer: string;
            created_at: string;
            updated_at: string;
          }
        | undefined;
      if (!row) return null;
      const modRows = this.db
        .prepare("SELECT * FROM study_modules WHERE plan_id = ? ORDER BY sequence ASC")
        .all(row.id) as unknown as ModuleRow[];
      return {
        id: row.id,
        goalId: row.goal_id,
        version: row.version,
        title: row.title,
        summary: row.summary,
        totalEstimatedHours: row.total_estimated_hours,
        estimateDisclaimer: row.estimate_disclaimer,
        modules: modRows.map(mapModule),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    } catch (err) {
      wrapDbError("learning.getLatestPlanByGoal", err);
    }
  }

  public saveExercise(ex: StudyExerciseRecord): StudyExerciseRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO study_exercises (
            id, goal_id, module_id, knowledge_item_id, kind, difficulty, prompt,
            expected_keywords_json, rubric_json, reference_solution, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET status = excluded.status`,
        )
        .run(
          ex.id,
          ex.goalId,
          ex.moduleId,
          ex.knowledgeItemId,
          ex.kind,
          ex.difficulty,
          ex.prompt,
          JSON.stringify(ex.expectedKeywords),
          JSON.stringify(ex.rubric),
          ex.referenceSolution,
          ex.status,
          ex.createdAt,
        );
      return ex;
    } catch (err) {
      wrapDbError("learning.saveExercise", err);
    }
  }

  public findExerciseById(id: string): StudyExerciseRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM study_exercises WHERE id = ?").get(id) as
        | ExerciseRow
        | undefined;
      return row ? mapExercise(row) : null;
    } catch (err) {
      wrapDbError("learning.findExerciseById", err);
    }
  }

  public listExercises(filter?: { goalId?: string; moduleId?: string }): StudyExerciseRecord[] {
    try {
      const clauses: string[] = [];
      const args: string[] = [];
      if (filter?.goalId) {
        clauses.push("goal_id = ?");
        args.push(filter.goalId);
      }
      if (filter?.moduleId) {
        clauses.push("module_id = ?");
        args.push(filter.moduleId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM study_exercises ${where} ORDER BY created_at DESC`)
        .all(...args) as unknown as ExerciseRow[];
      return rows.map(mapExercise);
    } catch (err) {
      wrapDbError("learning.listExercises", err);
    }
  }

  public saveSubmission(sub: ExerciseSubmissionRecord): ExerciseSubmissionRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO exercise_submissions
           (id, exercise_id, answer, score, passed, feedback, missing_concepts_json, submitted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sub.id,
          sub.exerciseId,
          sub.answer,
          sub.score,
          sub.passed ? 1 : 0,
          sub.feedback,
          JSON.stringify(sub.missingConcepts),
          sub.submittedAt,
        );
      return sub;
    } catch (err) {
      wrapDbError("learning.saveSubmission", err);
    }
  }

  public listSubmissions(exerciseId: string): ExerciseSubmissionRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM exercise_submissions WHERE exercise_id = ? ORDER BY submitted_at DESC",
        )
        .all(exerciseId) as unknown as Array<{
        id: string;
        exercise_id: string;
        answer: string;
        score: number;
        passed: number;
        feedback: string;
        missing_concepts_json: string;
        submitted_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        exerciseId: r.exercise_id,
        answer: r.answer,
        score: r.score,
        passed: Boolean(r.passed),
        feedback: r.feedback,
        missingConcepts: parseJson<string[]>(r.missing_concepts_json, []),
        submittedAt: r.submitted_at,
      }));
    } catch (err) {
      wrapDbError("learning.listSubmissions", err);
    }
  }

  public upsertProgress(entry: LearningProgressRecord): LearningProgressRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO learning_progress
           (id, goal_id, module_id, knowledge_item_id, concept, status, evidence, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(goal_id, concept) DO UPDATE SET
             module_id = COALESCE(excluded.module_id, learning_progress.module_id),
             knowledge_item_id = COALESCE(excluded.knowledge_item_id, learning_progress.knowledge_item_id),
             status = excluded.status,
             evidence = excluded.evidence,
             updated_at = excluded.updated_at`,
        )
        .run(
          entry.id,
          entry.goalId,
          entry.moduleId,
          entry.knowledgeItemId,
          entry.concept,
          entry.status,
          entry.evidence,
          entry.updatedAt,
        );
      return entry;
    } catch (err) {
      wrapDbError("learning.upsertProgress", err);
    }
  }

  public listProgress(goalId: string): LearningProgressRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM learning_progress WHERE goal_id = ? ORDER BY updated_at DESC")
        .all(goalId) as unknown as Array<{
        id: string;
        goal_id: string;
        module_id: string | null;
        knowledge_item_id: string | null;
        concept: string;
        status: string;
        evidence: string;
        updated_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        goalId: r.goal_id,
        moduleId: r.module_id,
        knowledgeItemId: r.knowledge_item_id,
        concept: r.concept,
        status: r.status as CompetencyStatus,
        evidence: r.evidence,
        updatedAt: r.updated_at,
      }));
    } catch (err) {
      wrapDbError("learning.listProgress", err);
    }
  }

  public recordAdaptation(rec: LearningAdaptationRecord): LearningAdaptationRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO learning_adaptations
           (id, goal_id, plan_id, trigger_exercise_id, action, reason, changes_summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.goalId,
          rec.planId,
          rec.triggerExerciseId,
          rec.action,
          rec.reason,
          rec.changesSummary,
          rec.createdAt,
        );
      return rec;
    } catch (err) {
      wrapDbError("learning.recordAdaptation", err);
    }
  }

  public listAdaptations(goalId?: string): LearningAdaptationRecord[] {
    try {
      const rows = goalId
        ? (this.db
            .prepare(
              "SELECT * FROM learning_adaptations WHERE goal_id = ? ORDER BY created_at DESC",
            )
            .all(goalId) as unknown as Array<{
            id: string;
            goal_id: string;
            plan_id: string;
            trigger_exercise_id: string | null;
            action: string;
            reason: string;
            changes_summary: string;
            created_at: string;
          }>)
        : (this.db
            .prepare("SELECT * FROM learning_adaptations ORDER BY created_at DESC LIMIT 50")
            .all() as unknown as Array<{
            id: string;
            goal_id: string;
            plan_id: string;
            trigger_exercise_id: string | null;
            action: string;
            reason: string;
            changes_summary: string;
            created_at: string;
          }>);
      return rows.map((r) => ({
        id: r.id,
        goalId: r.goal_id,
        planId: r.plan_id,
        triggerExerciseId: r.trigger_exercise_id,
        action: r.action as LearningAdaptationRecord["action"],
        reason: r.reason,
        changesSummary: r.changes_summary,
        createdAt: r.created_at,
      }));
    } catch (err) {
      wrapDbError("learning.listAdaptations", err);
    }
  }
}
