import { PlannerError } from "../../kernel/errors.js";
import type { WorkPlan } from "../../kernel/work-types.js";
import { WorkPlanSchema } from "./schemas.js";

export interface PlanValidationResult {
  plan: WorkPlan;
  independentTaskKeys: string[];
  sequentialTaskKeys: string[];
  topologicalOrder: string[];
}

/**
 * Validates a raw plan candidate strictly against WorkPlanSchema, stage/task referential
 * consistency, and DAG acyclicity (rejecting unknown dependencies, self-dependencies,
 * duplicate keys, and dependency cycles).
 */
export function validateWorkPlan(rawPlan: unknown): PlanValidationResult {
  const parsed = WorkPlanSchema.safeParse(rawPlan);
  if (!parsed.success) {
    throw new PlannerError("Generated work plan failed schema validation", {
      details: { issues: parsed.error.issues },
    });
  }

  const plan: WorkPlan = parsed.data;

  // 1. Unique stage IDs
  const stageIds = new Set<string>();
  for (const stage of plan.stages) {
    if (stageIds.has(stage.id)) {
      throw new PlannerError(`Duplicate stage id '${stage.id}' in work plan`, {
        details: { stageId: stage.id },
      });
    }
    stageIds.add(stage.id);
  }

  // 2. Unique task keys and valid stage references
  const taskMap = new Map<string, (typeof plan.tasks)[number]>();
  for (const task of plan.tasks) {
    if (taskMap.has(task.key)) {
      throw new PlannerError(`Duplicate task key '${task.key}' in work plan`, {
        details: { taskKey: task.key },
      });
    }
    if (!stageIds.has(task.stageId)) {
      throw new PlannerError(`Task '${task.key}' references unknown stage '${task.stageId}'`, {
        details: { taskKey: task.key, stageId: task.stageId },
      });
    }
    taskMap.set(task.key, task);
  }

  // 3. Validate dependencies exist and no self-dependency
  for (const task of plan.tasks) {
    const seenDeps = new Set<string>();
    for (const depKey of task.dependencies) {
      if (depKey === task.key) {
        throw new PlannerError(`Task '${task.key}' cannot depend on itself`, {
          details: { taskKey: task.key },
        });
      }
      if (!taskMap.has(depKey)) {
        throw new PlannerError(`Task '${task.key}' references unknown dependency '${depKey}'`, {
          details: { taskKey: task.key, missingDependency: depKey },
        });
      }
      if (seenDeps.has(depKey)) {
        throw new PlannerError(`Task '${task.key}' lists duplicate dependency '${depKey}'`, {
          details: { taskKey: task.key, duplicateDependency: depKey },
        });
      }
      seenDeps.add(depKey);
    }
  }

  // 4. Validate impossibleTasks and informationGaps reference valid task keys
  for (const item of plan.impossibleTasks) {
    if (!taskMap.has(item.taskKey)) {
      throw new PlannerError(`impossibleTasks references unknown task key '${item.taskKey}'`, {
        details: { taskKey: item.taskKey },
      });
    }
  }
  for (const gap of plan.informationGaps) {
    if (!taskMap.has(gap.taskKey)) {
      throw new PlannerError(`informationGaps references unknown task key '${gap.taskKey}'`, {
        details: { taskKey: gap.taskKey },
      });
    }
  }

  // 5. Cycle detection & topological sort via DFS (0=unvisited, 1=visiting, 2=visited)
  const state = new Map<string, number>();
  const topologicalOrder: string[] = [];

  const visit = (key: string, trail: string[]): void => {
    const current = state.get(key) ?? 0;
    if (current === 1) {
      const cycleStart = trail.indexOf(key);
      const cyclePath = [...trail.slice(cycleStart), key];
      throw new PlannerError(`Dependency cycle detected in work plan: ${cyclePath.join(" -> ")}`, {
        details: { cycle: cyclePath },
      });
    }
    if (current === 2) {
      return;
    }

    state.set(key, 1);
    const task = taskMap.get(key);
    if (task) {
      for (const dep of task.dependencies) {
        visit(dep, [...trail, key]);
      }
    }
    state.set(key, 2);
    topologicalOrder.push(key);
  };

  for (const task of plan.tasks) {
    if ((state.get(task.key) ?? 0) === 0) {
      visit(task.key, []);
    }
  }

  const independentTaskKeys = plan.tasks
    .filter((task) => task.dependencies.length === 0)
    .map((task) => task.key);
  const sequentialTaskKeys = plan.tasks
    .filter((task) => task.dependencies.length > 0)
    .map((task) => task.key);

  return {
    plan,
    independentTaskKeys,
    sequentialTaskKeys,
    topologicalOrder,
  };
}
