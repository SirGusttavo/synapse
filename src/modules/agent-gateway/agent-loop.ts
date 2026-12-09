import crypto from "node:crypto";
import type { AgentConfig } from "../../config/schema.js";
import { AgentLimitError, AgentProviderError } from "../../kernel/errors.js";
import type { ModelRouteDecision, ModelTaskProfile } from "../../kernel/stage5-types.js";
import type {
  AgentSessionRecord,
  AgentSessionStatus,
  ISessionRepository,
} from "../../storage/repositories/session-repository.js";
import { redactText } from "../security/redactor.js";
import { buildDefaultSystemInstruction, type ContextManager } from "./context-manager.js";
import type { AgentGateway } from "./gateway.js";
import type { ToolSchemaConverter } from "./schema-converter.js";
import type { DispatchedToolCallOutcome, ToolCallDispatcher } from "./tool-dispatcher.js";
import type { FunctionResultProtocolStep, TokenUsage } from "./types.js";

export interface IAgentLoopProviderRouter {
  route(
    profile: ModelTaskProfile,
    opts?: { providerId?: string; model?: string; requireToolCalling?: boolean },
  ): Promise<ModelRouteDecision>;
}

export interface AgentLoopUsageEvent {
  providerId: string;
  model: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  /** Explicit cost in USD when known (0 for local free models, null when unknown — never fabricated). */
  estimatedCostUsd: number | null;
}

export interface AgentLoopOptions {
  sessionRepository: ISessionRepository;
  contextManager: ContextManager;
  gateway: AgentGateway;
  schemaConverter: ToolSchemaConverter;
  dispatcher: ToolCallDispatcher;
  workspaceDir: string;
  agentConfig: AgentConfig;
  providerRouter?: IAgentLoopProviderRouter;
  onUsageRecorded?: (event: AgentLoopUsageEvent) => void;
}

export interface RunAgentPromptOptions {
  prompt: string;
  sessionId?: string;
  providerId?: string;
  model?: string;
  maxIterations?: number;
  workingDirectory?: string;
  systemInstruction?: string;
  signal?: AbortSignal;
  onToolCallDispatched?: (info: {
    callId: string;
    toolName: string;
    outcome: DispatchedToolCallOutcome;
  }) => void;
}

export interface AgentLoopResult {
  session: AgentSessionRecord;
  outputText: string;
  iterationsUsed: number;
  toolCallsExecuted: number;
  usage: TokenUsage;
}

export class AgentLoop {
  private readonly sessionRepository: ISessionRepository;
  private readonly contextManager: ContextManager;
  private readonly gateway: AgentGateway;
  private readonly schemaConverter: ToolSchemaConverter;
  private readonly dispatcher: ToolCallDispatcher;
  private readonly workspaceDir: string;
  private readonly agentConfig: AgentConfig;
  private providerRouter?: IAgentLoopProviderRouter;
  private onUsageRecorded?: (event: AgentLoopUsageEvent) => void;

  constructor(options: AgentLoopOptions) {
    this.sessionRepository = options.sessionRepository;
    this.contextManager = options.contextManager;
    this.gateway = options.gateway;
    this.schemaConverter = options.schemaConverter;
    this.dispatcher = options.dispatcher;
    this.workspaceDir = options.workspaceDir;
    this.agentConfig = options.agentConfig;
    this.providerRouter = options.providerRouter;
    this.onUsageRecorded = options.onUsageRecorded;
  }

  public setProviderRouter(router: IAgentLoopProviderRouter): void {
    this.providerRouter = router;
  }

  public setUsageRecorder(recorder: (event: AgentLoopUsageEvent) => void): void {
    this.onUsageRecorded = recorder;
  }

  private getOrCreateSession(params: {
    sessionId?: string;
    providerId?: string;
    model?: string;
  }): AgentSessionRecord {
    if (params.sessionId) {
      const existing = this.sessionRepository.findSessionById(params.sessionId);
      if (!existing) {
        throw new AgentProviderError(`Agent session '${params.sessionId}' not found`, {
          details: { sessionId: params.sessionId },
        });
      }
      // Lock any lingering IN_PROGRESS tool calls from interrupted runs into INDETERMINATE
      this.sessionRepository.markInProgressToolCallsIndeterminate(existing.id);
      // Reconcile any orphaned function_call steps in interrupted cycles before starting a new cycle
      this.contextManager.reconcileInterruptedCycles(existing.id);

      const reactivated: AgentSessionRecord = {
        ...existing,
        provider: params.providerId ?? existing.provider,
        model: params.model ?? existing.model,
        status: "ACTIVE",
        updatedAt: new Date().toISOString(),
      };
      this.sessionRepository.updateSession(reactivated);
      return reactivated;
    }

    const now = new Date().toISOString();
    const created: AgentSessionRecord = {
      id: crypto.randomUUID(),
      provider: params.providerId ?? this.gateway.getDefaultProviderId(),
      model: params.model ?? this.agentConfig.defaultModel,
      workspaceDir: this.workspaceDir,
      status: "ACTIVE",
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalThoughtTokens: 0,
      totalTokens: 0,
      iterationCount: 0,
      toolCallCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.sessionRepository.createSession(created);
    return created;
  }

  public async run(options: RunAgentPromptOptions): Promise<AgentLoopResult> {
    const maxIterations = options.maxIterations ?? this.agentConfig.maxIterations;
    const workingDirectory = options.workingDirectory ?? this.workspaceDir;
    const systemInstruction =
      options.systemInstruction ?? buildDefaultSystemInstruction(this.workspaceDir);

    let resolvedProviderId = options.providerId;
    let resolvedModel = options.model;
    if (!resolvedProviderId && !options.sessionId && this.providerRouter) {
      const decision = await this.providerRouter.route("CODE_ANALYSIS", {
        model: options.model,
        requireToolCalling: true,
      });
      if (decision.providerId) {
        resolvedProviderId = decision.providerId;
        resolvedModel = options.model ?? decision.model ?? undefined;
      }
    }

    let session = this.getOrCreateSession({
      sessionId: options.sessionId,
      providerId: resolvedProviderId,
      model: resolvedModel,
    });
    const providerId = session.provider;
    const model = session.model;

    const updateSessionState = (
      patch: Partial<AgentSessionRecord> & { status?: AgentSessionStatus },
    ): AgentSessionRecord => {
      session = {
        ...session,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      this.sessionRepository.updateSession(session);
      return session;
    };

    const cycleId = this.contextManager.startNewCycleWithUserInput(session.id, options.prompt);

    const runUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
    };
    let iterationsUsed = 0;
    let toolCallsExecuted = 0;

    try {
      while (iterationsUsed < maxIterations) {
        if (options.signal?.aborted) {
          updateSessionState({ status: "ABORTED" });
          throw new AgentProviderError("Agent execution aborted by signal", {
            details: { sessionId: session.id },
          });
        }

        const contextWindow = this.contextManager.buildContextWindow(
          session.id,
          this.agentConfig.maxContextChars,
        );

        // Conservative pre-request input token estimate (~4 chars/token) to prevent obvious budget overruns before calling API
        const estimatedInputTokens = Math.max(
          1,
          Math.ceil((contextWindow.estimatedChars + systemInstruction.length) / 4),
        );
        if (
          session.totalTokens >= this.agentConfig.maxSessionTokens ||
          session.totalTokens + estimatedInputTokens > this.agentConfig.maxSessionTokens
        ) {
          updateSessionState({ status: "LIMIT_EXCEEDED" });
          throw new AgentLimitError(
            `Session token budget exceeded (${session.totalTokens} used + ~${estimatedInputTokens} estimated input > ${this.agentConfig.maxSessionTokens})`,
            {
              details: {
                sessionId: session.id,
                totalTokens: session.totalTokens,
                estimatedInputTokens,
                maxSessionTokens: this.agentConfig.maxSessionTokens,
              },
            },
          );
        }

        const turnStartedMs = Date.now();
        const turnResponse = await this.gateway.generateInteraction(
          {
            model,
            systemInstruction,
            steps: contextWindow.steps,
            tools: this.schemaConverter.getDeclarations(),
            signal: options.signal,
          },
          providerId,
        );
        const turnDurationMs = Math.max(0, Date.now() - turnStartedMs);

        iterationsUsed += 1;
        runUsage.inputTokens += turnResponse.usage.inputTokens;
        runUsage.outputTokens += turnResponse.usage.outputTokens;
        runUsage.thoughtTokens += turnResponse.usage.thoughtTokens;
        runUsage.totalTokens += turnResponse.usage.totalTokens;

        if (this.onUsageRecorded && turnResponse.usage.totalTokens > 0) {
          const providerMeta = this.gateway.getProviderMetadata(providerId);
          const estimatedCostUsd =
            providerMeta.locality === "local" && providerMeta.costClass === "free" ? 0 : null;
          this.onUsageRecorded({
            providerId,
            model,
            durationMs: turnDurationMs,
            inputTokens: turnResponse.usage.inputTokens,
            outputTokens: turnResponse.usage.outputTokens,
            thoughtTokens: turnResponse.usage.thoughtTokens,
            totalTokens: turnResponse.usage.totalTokens,
            estimatedCostUsd,
          });
        }

        updateSessionState({
          totalInputTokens: session.totalInputTokens + turnResponse.usage.inputTokens,
          totalOutputTokens: session.totalOutputTokens + turnResponse.usage.outputTokens,
          totalThoughtTokens: session.totalThoughtTokens + turnResponse.usage.thoughtTokens,
          totalTokens: session.totalTokens + turnResponse.usage.totalTokens,
          iterationCount: session.iterationCount + 1,
        });

        // Persist model output steps (thought, function_call, model_output) in the active cycle
        this.contextManager.appendProtocolSteps(session.id, cycleId, turnResponse.outputSteps);

        if (turnResponse.toolCalls.length === 0) {
          if (session.totalTokens > this.agentConfig.maxSessionTokens) {
            updateSessionState({ status: "LIMIT_EXCEEDED" });
            throw new AgentLimitError(
              `Session token budget exceeded after interaction (${session.totalTokens} > ${this.agentConfig.maxSessionTokens})`,
              { details: { sessionId: session.id, totalTokens: session.totalTokens } },
            );
          }
          updateSessionState({ status: "COMPLETED" });
          return {
            session,
            outputText: redactText(turnResponse.outputText),
            iterationsUsed,
            toolCallsExecuted,
            usage: runUsage,
          };
        }

        // Post-turn circuit breaker before executing tool calls if token budget was reached
        if (session.totalTokens >= this.agentConfig.maxSessionTokens) {
          this.contextManager.reconcileInterruptedCycles(session.id);
          updateSessionState({ status: "LIMIT_EXCEEDED" });
          throw new AgentLimitError(
            `Session token budget exceeded (${session.totalTokens} >= ${this.agentConfig.maxSessionTokens})`,
            { details: { sessionId: session.id, totalTokens: session.totalTokens } },
          );
        }

        // Process all returned function calls sequentially, respecting WorkspaceLock and maxToolCalls
        const functionResults: FunctionResultProtocolStep[] = [];
        const actor = `agent:${providerId}:${model}`;

        for (const call of turnResponse.toolCalls) {
          if (options.signal?.aborted) {
            if (functionResults.length > 0) {
              this.contextManager.appendFunctionResults(session.id, cycleId, functionResults);
            }
            this.contextManager.reconcileInterruptedCycles(session.id);
            updateSessionState({ status: "ABORTED" });
            throw new AgentProviderError("Agent execution aborted by signal", {
              details: { sessionId: session.id },
            });
          }

          if (session.toolCallCount >= this.agentConfig.maxToolCalls) {
            if (functionResults.length > 0) {
              this.contextManager.appendFunctionResults(session.id, cycleId, functionResults);
            }
            this.contextManager.reconcileInterruptedCycles(session.id);
            updateSessionState({ status: "LIMIT_EXCEEDED" });
            throw new AgentLimitError(
              `Session tool call limit exceeded (${session.toolCallCount} >= ${this.agentConfig.maxToolCalls})`,
              { details: { sessionId: session.id, toolCallCount: session.toolCallCount } },
            );
          }

          const dispatchOutcome = await this.dispatcher.dispatch({
            sessionId: session.id,
            call,
            workingDirectory,
            actor,
            signal: options.signal,
          });

          toolCallsExecuted += 1;
          updateSessionState({
            toolCallCount: session.toolCallCount + 1,
          });

          functionResults.push(dispatchOutcome.functionResultStep);

          options.onToolCallDispatched?.({
            callId: call.callId,
            toolName: dispatchOutcome.internalToolName ?? call.apiFunctionName,
            outcome: dispatchOutcome,
          });

          if (options.signal?.aborted) {
            this.contextManager.appendFunctionResults(session.id, cycleId, functionResults);
            this.contextManager.reconcileInterruptedCycles(session.id);
            updateSessionState({ status: "ABORTED" });
            throw new AgentProviderError("Agent execution aborted by signal", {
              details: { sessionId: session.id },
            });
          }
        }

        // Persist all matching function_result steps in the same cycle before next stateless turn
        this.contextManager.appendFunctionResults(session.id, cycleId, functionResults);
      }

      updateSessionState({ status: "LIMIT_EXCEEDED" });
      throw new AgentLimitError(`Agent exceeded maximum iterations per run (${maxIterations})`, {
        details: { sessionId: session.id, maxIterations },
      });
    } catch (error) {
      try {
        this.sessionRepository.markInProgressToolCallsIndeterminate(session.id);
        this.contextManager.reconcileInterruptedCycles(session.id);
      } catch {
        // Best-effort cleanup on unexpected error
      }
      if (session.status === "ACTIVE") {
        updateSessionState({ status: options.signal?.aborted ? "ABORTED" : "FAILED" });
      }
      throw error;
    }
  }
}
