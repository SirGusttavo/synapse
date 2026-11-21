import crypto from "node:crypto";
import type { AgentConfig } from "../../config/schema.js";
import { AgentLimitError, AgentProviderError } from "../../core/errors.js";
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

export interface AgentLoopOptions {
  sessionRepository: ISessionRepository;
  contextManager: ContextManager;
  gateway: AgentGateway;
  schemaConverter: ToolSchemaConverter;
  dispatcher: ToolCallDispatcher;
  workspaceDir: string;
  agentConfig: AgentConfig;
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

  constructor(options: AgentLoopOptions) {
    this.sessionRepository = options.sessionRepository;
    this.contextManager = options.contextManager;
    this.gateway = options.gateway;
    this.schemaConverter = options.schemaConverter;
    this.dispatcher = options.dispatcher;
    this.workspaceDir = options.workspaceDir;
    this.agentConfig = options.agentConfig;
  }

  private getOrCreateSession(params: {
    sessionId?: string;
    providerId: string;
    model: string;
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

      const reactivated: AgentSessionRecord = {
        ...existing,
        model: params.model,
        status: "ACTIVE",
        updatedAt: new Date().toISOString(),
      };
      this.sessionRepository.updateSession(reactivated);
      return reactivated;
    }

    const now = new Date().toISOString();
    const created: AgentSessionRecord = {
      id: crypto.randomUUID(),
      provider: params.providerId,
      model: params.model,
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
    const providerId = options.providerId ?? this.agentConfig.defaultProvider;
    const model = options.model ?? this.agentConfig.defaultModel;
    const maxIterations = options.maxIterations ?? this.agentConfig.maxIterations;
    const workingDirectory = options.workingDirectory ?? this.workspaceDir;
    const systemInstruction =
      options.systemInstruction ?? buildDefaultSystemInstruction(this.workspaceDir);

    let session = this.getOrCreateSession({
      sessionId: options.sessionId,
      providerId,
      model,
    });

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

        if (session.totalTokens >= this.agentConfig.maxSessionTokens) {
          updateSessionState({ status: "LIMIT_EXCEEDED" });
          throw new AgentLimitError(
            `Session token budget exceeded (${session.totalTokens} >= ${this.agentConfig.maxSessionTokens})`,
            { details: { sessionId: session.id, totalTokens: session.totalTokens } },
          );
        }

        const contextWindow = this.contextManager.buildContextWindow(
          session.id,
          this.agentConfig.maxContextChars,
        );

        const turnResponse = await this.gateway.generateInteraction(
          {
            model,
            store: false,
            systemInstruction,
            steps: contextWindow.steps,
            tools: this.schemaConverter.getDeclarations(),
            signal: options.signal,
          },
          providerId,
        );

        iterationsUsed += 1;
        runUsage.inputTokens += turnResponse.usage.inputTokens;
        runUsage.outputTokens += turnResponse.usage.outputTokens;
        runUsage.thoughtTokens += turnResponse.usage.thoughtTokens;
        runUsage.totalTokens += turnResponse.usage.totalTokens;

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
          updateSessionState({ status: "COMPLETED" });
          return {
            session,
            outputText: redactText(turnResponse.outputText),
            iterationsUsed,
            toolCallsExecuted,
            usage: runUsage,
          };
        }

        // Process all returned function calls sequentially, respecting WorkspaceLock and maxToolCalls
        const functionResults: FunctionResultProtocolStep[] = [];
        const actor = `agent:${providerId}:${model}`;

        for (const call of turnResponse.toolCalls) {
          if (session.toolCallCount >= this.agentConfig.maxToolCalls) {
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
        }

        // Persist all matching function_result steps in the same cycle before next stateless turn
        this.contextManager.appendFunctionResults(session.id, cycleId, functionResults);
      }

      updateSessionState({ status: "LIMIT_EXCEEDED" });
      throw new AgentLimitError(`Agent exceeded maximum iterations per run (${maxIterations})`, {
        details: { sessionId: session.id, maxIterations },
      });
    } catch (error) {
      if (session.status === "ACTIVE") {
        updateSessionState({ status: "FAILED" });
      }
      throw error;
    }
  }
}
