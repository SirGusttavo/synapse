import type { Migration } from "./types.js";

export const MIGRATION_010_LEARNING_INTELLIGENCE: Migration = {
  version: 10,
  name: "learning_intelligence",
  sql: `
    CREATE TABLE IF NOT EXISTS learning_goals (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      current_level TEXT NOT NULL DEFAULT 'BEGINNER',
      target_level TEXT NOT NULL DEFAULT 'INTERMEDIATE',
      deadline TEXT,
      weekly_hours INTEGER NOT NULL DEFAULT 5,
      priority TEXT NOT NULL DEFAULT 'MEDIUM',
      success_criteria_json TEXT NOT NULL DEFAULT '[]',
      topic_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS study_plans (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      total_estimated_hours REAL NOT NULL DEFAULT 0,
      estimate_disclaimer TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (goal_id) REFERENCES learning_goals(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_study_plans_goal
      ON study_plans (goal_id, version DESC);

    CREATE TABLE IF NOT EXISTS study_modules (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      title TEXT NOT NULL,
      objectives_json TEXT NOT NULL DEFAULT '[]',
      prerequisites_json TEXT NOT NULL DEFAULT '[]',
      estimated_hours REAL NOT NULL DEFAULT 2,
      deliverables_json TEXT NOT NULL DEFAULT '[]',
      evaluation_criteria_json TEXT NOT NULL DEFAULT '[]',
      knowledge_item_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'NOT_STARTED',
      FOREIGN KEY (plan_id) REFERENCES study_plans(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_study_modules_plan_seq
      ON study_modules (plan_id, sequence ASC);

    CREATE TABLE IF NOT EXISTS study_exercises (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      module_id TEXT NOT NULL,
      knowledge_item_id TEXT,
      kind TEXT NOT NULL,
      difficulty TEXT NOT NULL DEFAULT 'MEDIUM',
      prompt TEXT NOT NULL,
      expected_keywords_json TEXT NOT NULL DEFAULT '[]',
      rubric_json TEXT NOT NULL DEFAULT '[]',
      reference_solution TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL,
      FOREIGN KEY (goal_id) REFERENCES learning_goals(id) ON DELETE CASCADE,
      FOREIGN KEY (module_id) REFERENCES study_modules(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_study_exercises_goal
      ON study_exercises (goal_id, module_id);

    CREATE TABLE IF NOT EXISTS exercise_submissions (
      id TEXT PRIMARY KEY,
      exercise_id TEXT NOT NULL,
      answer TEXT NOT NULL,
      score INTEGER NOT NULL,
      passed INTEGER NOT NULL DEFAULT 0,
      feedback TEXT NOT NULL,
      missing_concepts_json TEXT NOT NULL DEFAULT '[]',
      submitted_at TEXT NOT NULL,
      FOREIGN KEY (exercise_id) REFERENCES study_exercises(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS learning_progress (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      module_id TEXT,
      knowledge_item_id TEXT,
      concept TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (goal_id, concept),
      FOREIGN KEY (goal_id) REFERENCES learning_goals(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS learning_adaptations (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      trigger_exercise_id TEXT,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      changes_summary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (goal_id) REFERENCES learning_goals(id) ON DELETE CASCADE
    );
  `,
};
