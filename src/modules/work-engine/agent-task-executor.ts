import {
  AgentLimitError,
  AgentProviderError,
  PolicyDeniedError,
  SynapseError,
} from "../../kernel/errors.js";
import type { AgentLoop, IAgentLoopProviderRouter } from "../agent-gateway/index.js";
import type { AuthorizedProjectWorkspace } from "../project-registry/index.js";
import { redactText } from "../security/index.js";
import type {
  IWorkTaskExecutor,
  WorkTaskExecutionOutcome,
  WorkTaskExecutionRequest,
} from "./types.js";

export type ProjectAgentLoopResolver = (workspace: AuthorizedProjectWorkspace) => AgentLoop;

export interface AgentLoopTaskExecutorOptions {
  resolveAgentLoop: ProjectAgentLoopResolver;
  resolveWorkspace: (projectId: string) => AuthorizedProjectWorkspace;
  defaultProviderId?: string;
  providerRouter?: IAgentLoopProviderRouter;
}

function buildTaskPrompt(request: WorkTaskExecutionRequest): string {
  const { work, task } = request;
  const lines = [
    `Execute the following work task within the authorized project workspace:`,
    `Work Title: ${work.title}`,
    `Work Objective: ${work.objective}`,
    `Task [${task.planTaskKey}]: ${task.title}`,
    `Task Description: ${task.description}`,
  ];
  if (!task.hasSideEffects) {
    lines.push(
      "Constraint: This task is designated as read-only / no side effects. Do NOT modify files or execute mutating commands.",
    );
  }
  lines.push(
    "Provide a concise, factual summary of what was verified or accomplished, clearly distinguishing observed outputs from inferences.",
  );
  return lines.join("\n");
}

/**
 * Executes WorkTasks by delegating to the existing AgentLoop bound to the
 * project's isolated execution scope (PolicyEngine + WorkspaceGuard + WorkspaceLock + ExecutionEngine).
 * Never duplicates AgentLoop, never bypasses security, and never falls back to paid APIs.
 */
export class AgentLoopTaskExecutor implements IWorkTaskExecutor {
  public readonly id = "agent-loop";
  private readonly resolveAgentLoop: ProjectAgentLoopResolver;
  private readonly resolveWorkspace: (projectId: string) => AuthorizedProjectWorkspace;
  private readonly defaultProviderId?: string;
  private providerRouter?: IAgentLoopProviderRouter;

  constructor(options: AgentLoopTaskExecutorOptions) {
    this.resolveAgentLoop = options.resolveAgentLoop;
    this.resolveWorkspace = options.resolveWorkspace;
    this.defaultProviderId = options.defaultProviderId;
    this.providerRouter = options.providerRouter;
  }

  public setProviderRouter(router: IAgentLoopProviderRouter): void {
    this.providerRouter = router;
  }

  public async executeTask(request: WorkTaskExecutionRequest): Promise<WorkTaskExecutionOutcome> {
    const workspace = this.resolveWorkspace(request.project.id);
    const agentLoop = this.resolveAgentLoop(workspace);
    const taskProvider =
      request.task.assignedProvider && request.task.assignedProvider !== this.id
        ? request.task.assignedProvider
        : undefined;
    let providerId = request.providerId ?? taskProvider;
    let model = request.model;

    if (!providerId && this.providerRouter) {
      const decision = await this.providerRouter.route("CODE_ANALYSIS", {
        model: request.model,
        requireToolCalling: true,
      });
      if (decision.providerId) {
        providerId = decision.providerId;
        model = request.model ?? decision.model ?? undefined;
      }
    }
    if (!providerId) {
      providerId = this.defaultProviderId;
    }

    let observedToolCalls = 0;

    try {
      const result = await agentLoop.run({
        prompt: buildTaskPrompt(request),
        systemInstruction: request.contextBundle.systemInstruction,
        workingDirectory: workspace.canonicalRootPath,
        providerId,
        model,
        maxIterations: request.maxIterations,
        signal: request.signal,
        onToolCallDispatched: () => {
          observedToolCalls += 1;
        },
      });

      const cleanOutput = redactText(result.outputText.trim());
      const summary =
        cleanOutput.length > 500
          ? `${cleanOutput.slice(0, 497)}...`
          : cleanOutput || "Task executed.";

      return {
        status: "completed",
        summary,
        outputText: cleanOutput,
        sessionId: result.session.id,
        providerId: result.session.provider,
        toolCallsExecuted: result.toolCallsExecuted,
        observedEvidence: result.toolCallsExecuted > 0,
        data: {
          iterationsUsed: result.iterationsUsed,
          toolCallsExecuted: result.toolCallsExecuted,
          usage: result.usage,
        },
      };
    } catch (error) {
      if (request.signal?.aborted) {
        return {
          status: "interrupted",
          reason: "Execution aborted by signal",
          hasUncertainSideEffects: request.task.hasSideEffects || observedToolCalls > 0,
          providerId: providerId ?? null,
        };
      }

      if (error instanceof AgentProviderError) {
        return {
          status: "failed",
          code: "PROVIDER_UNAVAILABLE",
          message: redactText(error.message),
          retryable: true,
          reconciliationRequired: request.task.hasSideEffects && observedToolCalls > 0,
          providerId: providerId ?? null,
          details: error.details,
        };
      }

      if (error instanceof AgentLimitError) {
        return {
          status: "failed",
          code: "AGENT_LIMIT_EXCEEDED",
          message: redactText(error.message),
          retryable: true,
          reconciliationRequired: request.task.hasSideEffects && observedToolCalls > 0,
          providerId: providerId ?? null,
          details: error.details,
        };
      }

      if (error instanceof PolicyDeniedError) {
        return {
          status: "failed",
          code: "POLICY_DENIED",
          message: redactText(error.message),
          retryable: false,
          reconciliationRequired: false,
          providerId: providerId ?? null,
          details: error.details,
        };
      }

      return {
        status: "failed",
        code: error instanceof SynapseError ? error.code : "TASK_EXECUTION_ERROR",
        message: redactText(error instanceof Error ? error.message : String(error)),
        retryable: true,
        reconciliationRequired: request.task.hasSideEffects && observedToolCalls > 0,
        providerId: providerId ?? null,
      };
    }
  }
}
