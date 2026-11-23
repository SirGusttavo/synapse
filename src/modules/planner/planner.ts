import { PlannerError } from "../../kernel/errors.js";
import type { WorkPlan } from "../../kernel/work-types.js";
import {
  DeterministicPlanStrategy,
  type IPlanStrategy,
  type PlanGenerationInput,
} from "./deterministic-strategy.js";
import { type PlanValidationResult, validateWorkPlan } from "./validator.js";

export interface PlannerOptions {
  defaultStrategy?: IPlanStrategy;
  allowNetworkStrategies?: boolean;
}

export interface CreatePlanOptions {
  strategyId?: string;
}

export interface IPlanner {
  registerStrategy(strategy: IPlanStrategy): void;
  listStrategies(): string[];
  createPlan(
    input: PlanGenerationInput,
    options?: CreatePlanOptions,
  ): Promise<PlanValidationResult>;
  validatePlan(rawPlan: unknown): PlanValidationResult;
}

export class Planner implements IPlanner {
  private readonly strategies = new Map<string, IPlanStrategy>();
  private readonly defaultStrategyId: string;
  private readonly allowNetworkStrategies: boolean;

  constructor(options: PlannerOptions = {}) {
    const defaultStrategy = options.defaultStrategy ?? new DeterministicPlanStrategy();
    this.strategies.set(defaultStrategy.id, defaultStrategy);
    this.defaultStrategyId = defaultStrategy.id;
    this.allowNetworkStrategies = options.allowNetworkStrategies ?? false;
  }

  public registerStrategy(strategy: IPlanStrategy): void {
    this.strategies.set(strategy.id, strategy);
  }

  public listStrategies(): string[] {
    return [...this.strategies.keys()];
  }

  public validatePlan(rawPlan: unknown): PlanValidationResult {
    return validateWorkPlan(rawPlan);
  }

  public async createPlan(
    input: PlanGenerationInput,
    options: CreatePlanOptions = {},
  ): Promise<PlanValidationResult> {
    if (!input.objective || input.objective.trim().length === 0) {
      throw new PlannerError("Cannot generate work plan for an empty objective");
    }

    const strategyId = options.strategyId ?? this.defaultStrategyId;
    const strategy = this.strategies.get(strategyId);
    if (!strategy) {
      throw new PlannerError(`Unknown planning strategy '${strategyId}'`, {
        details: { strategyId, availableStrategies: this.listStrategies() },
      });
    }

    if (strategy.requiresNetwork && !this.allowNetworkStrategies) {
      throw new PlannerError(
        `Planning strategy '${strategyId}' requires network/external API access and is disabled unless explicitly opted in`,
        {
          details: { strategyId, requiresNetwork: true },
        },
      );
    }

    let rawPlan: WorkPlan;
    try {
      rawPlan = await strategy.generatePlan(input);
    } catch (error) {
      if (error instanceof PlannerError) {
        throw error;
      }
      throw new PlannerError(
        `Planning strategy '${strategyId}' failed: ${error instanceof Error ? error.message : String(error)}`,
        {
          details: { strategyId },
          cause: error,
        },
      );
    }

    return validateWorkPlan(rawPlan);
  }
}
