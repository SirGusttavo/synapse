import { describe, expect, it } from "vitest";
import { PlannerError } from "../../src/kernel/errors.js";
import type { ProjectRecord, WorkPlan } from "../../src/kernel/work-types.js";
import { type IPlanStrategy, Planner, validateWorkPlan } from "../../src/modules/planner/index.js";

const SAMPLE_PROJECT: ProjectRecord = {
  id: "proj-synth",
  name: "Synthetic Demo",
  rootPath: "C:\\tmp\\synthetic-demo",
  description: "Synthetic test project",
  status: "ACTIVE",
  policyFilePath: null,
  metadata: { stack: ["typescript"] },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
};

describe("Planner and WorkPlan validation", () => {
  it("generates a valid offline deterministic plan with independent and sequential tasks", async () => {
    const planner = new Planner();
    const result = await planner.createPlan({
      project: SAMPLE_PROJECT,
      objective:
        "Analise o estado atual do projeto, identifique pendencias tecnicas e elabore um plano priorizado.",
      constraints: ["read-only"],
      availableCapabilities: ["file.list", "file.read", "git.status", "git.log"],
    });

    expect(result.plan.strategy).toBe("deterministic");
    expect(result.plan.tasks.length).toBeGreaterThanOrEqual(3);
    expect(result.independentTaskKeys).toEqual(["inspect-structure", "review-docs-and-state"]);
    expect(result.sequentialTaskKeys).toContain("synthesize-findings");
    expect(result.topologicalOrder.indexOf("inspect-structure")).toBeLessThan(
      result.topologicalOrder.indexOf("synthesize-findings"),
    );
    expect(result.plan.impossibleTasks).toHaveLength(0);
  });

  it("identifies approval requirements, side effects, impossible tasks under read-only, and info gaps", async () => {
    const planner = new Planner();
    const result = await planner.createPlan({
      project: SAMPLE_PROJECT,
      objective: "Implementar nova feature e fazer deploy TBD",
      constraints: ["read-only", "no-network"],
      availableCapabilities: ["file.read"],
    });

    expect(result.plan.approvalRequirements.length).toBeGreaterThan(0);
    expect(result.plan.impossibleTasks.length).toBeGreaterThan(0);
    expect(result.plan.informationGaps.length).toBeGreaterThan(0);

    const applyTask = result.plan.tasks.find((t) => t.key === "apply-authorized-changes");
    expect(applyTask?.requiresApproval).toBe(true);
    expect(applyTask?.hasSideEffects).toBe(true);
    expect(applyTask?.impossibleInEnvironment).toBe(true);
  });

  it("rejects free text, malformed schemas, unknown dependencies, and dependency cycles", () => {
    expect(() => validateWorkPlan("Just run some commands")).toThrow(PlannerError);
    expect(() => validateWorkPlan({ tasks: [] })).toThrow(PlannerError);

    const cyclicPlan: WorkPlan = {
      version: 1,
      strategy: "custom",
      summary: "Cyclic plan",
      stages: [{ id: "s1", title: "Stage 1", description: "Desc", order: 1 }],
      tasks: [
        {
          key: "a",
          stageId: "s1",
          title: "Task A",
          description: "Depends on B",
          priority: "MEDIUM",
          sequence: 1,
          dependencies: ["b"],
          acceptanceCriteria: ["Done"],
          requiresApproval: false,
          hasSideEffects: false,
        },
        {
          key: "b",
          stageId: "s1",
          title: "Task B",
          description: "Depends on A",
          priority: "MEDIUM",
          sequence: 2,
          dependencies: ["a"],
          acceptanceCriteria: ["Done"],
          requiresApproval: false,
          hasSideEffects: false,
        },
      ],
      completionCriteria: ["All done"],
      risks: [],
      approvalRequirements: [],
      impossibleTasks: [],
      informationGaps: [],
      generatedAt: new Date().toISOString(),
    };

    expect(() => validateWorkPlan(cyclicPlan)).toThrow(/Dependency cycle detected/);

    const firstTask = cyclicPlan.tasks[0];
    if (!firstTask) {
      throw new Error("Expected firstTask");
    }
    const unknownDepPlan: WorkPlan = {
      ...cyclicPlan,
      tasks: [
        {
          ...firstTask,
          dependencies: ["non-existent"],
        },
      ],
    };
    expect(() => validateWorkPlan(unknownDepPlan)).toThrow(/unknown dependency/);
  });

  it("blocks network/AI planning strategies unless explicitly opted in and wraps strategy failures", async () => {
    const planner = new Planner({ allowNetworkStrategies: false });
    const fakeAiStrategy: IPlanStrategy = {
      id: "ai-opt-in",
      requiresNetwork: true,
      async generatePlan() {
        throw new Error("Should not be called when disabled");
      },
    };
    planner.registerStrategy(fakeAiStrategy);

    await expect(
      planner.createPlan(
        { project: SAMPLE_PROJECT, objective: "Analyze architecture cleanly" },
        { strategyId: "ai-opt-in" },
      ),
    ).rejects.toThrow(PlannerError);

    const failingStrategy: IPlanStrategy = {
      id: "broken-local",
      requiresNetwork: false,
      async generatePlan() {
        throw new Error("boom");
      },
    };
    planner.registerStrategy(failingStrategy);

    await expect(
      planner.createPlan(
        { project: SAMPLE_PROJECT, objective: "Analyze architecture cleanly" },
        { strategyId: "broken-local" },
      ),
    ).rejects.toThrow(PlannerError);
  });
});
