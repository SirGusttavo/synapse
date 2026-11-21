import type {
  AgentToolCallPersistenceStatus,
  ISessionRepository,
} from "../../storage/repositories/session-repository.js";
import type { ToolRegistry } from "../execution-engine/tool-registry.js";
import { redactText, redactValue } from "../security/redactor.js";
import type { TaskManager } from "../task-manager/manager.js";
import type { ToolSchemaConverter } from "./schema-converter.js";
import type { FunctionResultProtocolStep, ProviderToolCallRequest } from "./types.js";

export interface ToolCallDispatcherOptions {
  sessionRepository: ISessionRepository;
  toolRegistry: ToolRegistry;
  schemaConverter: ToolSchemaConverter;
  taskManager: TaskManager;
  maxToolResultChars: number;
}

export interface DispatchedToolCallOutcome {
  functionResultStep: FunctionResultProtocolStep;
  internalToolName: string | null;
  taskId: string | null;
  status: AgentToolCallPersistenceStatus;
  deduplicated: boolean;
}

function truncateString(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars)}\n...[TRUNCATED_FOR_CONTEXT_BUDGET]`,
    truncated: true,
  };
}

/**
 * Enforces the mandatory security chain for all model tool calls:
 * GeminiProvider -> AgentLoop -> ToolCallDispatcher -> TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine.
 *
 * Also enforces persistent deduplication and blocks automatic re-execution of
 * interrupted tool calls whose outcome is INDETERMINATE.
 */
export class ToolCallDispatcher {
  private readonly sessionRepository: ISessionRepository;
  private readonly toolRegistry: ToolRegistry;
  private readonly schemaConverter: ToolSchemaConverter;
  private readonly taskManager: TaskManager;
  private readonly maxToolResultChars: number;

  constructor(options: ToolCallDispatcherOptions) {
    this.sessionRepository = options.sessionRepository;
    this.toolRegistry = options.toolRegistry;
    this.schemaConverter = options.schemaConverter;
    this.taskManager = options.taskManager;
    this.maxToolResultChars = options.maxToolResultChars;
  }

  public async dispatch(params: {
    sessionId: string;
    call: ProviderToolCallRequest;
    workingDirectory: string;
    actor: string;
    signal?: AbortSignal;
  }): Promise<DispatchedToolCallOutcome> {
    const { sessionId, call, workingDirectory, actor, signal } = params;

    // 1. Check persistent deduplication & indeterminate execution guard
    const existing = this.sessionRepository.findToolCall(sessionId, call.callId);
    if (existing) {
      if (existing.status === "IN_PROGRESS" || existing.status === "INDETERMINATE") {
        if (existing.status === "IN_PROGRESS") {
          this.sessionRepository.updateToolCall({
            ...existing,
            status: "INDETERMINATE",
            isError: true,
            updatedAt: new Date().toISOString(),
          });
        }
        const indeterminatePayload = {
          status: "indeterminate",
          error:
            "This tool call was previously interrupted with an indeterminate outcome and cannot be re-executed automatically. Inspect the workspace state before retrying.",
        };
        return {
          functionResultStep: {
            type: "function_result",
            call_id: call.callId,
            name: call.apiFunctionName,
            is_error: true,
            result: indeterminatePayload,
          },
          internalToolName: existing.toolName,
          taskId: existing.taskId,
          status: "INDETERMINATE",
          deduplicated: true,
        };
      }

      if (existing.sanitizedResultJson !== null) {
        const cachedResult = JSON.parse(existing.sanitizedResultJson) as Record<string, unknown>;
        return {
          functionResultStep: {
            type: "function_result",
            call_id: call.callId,
            name: call.apiFunctionName,
            is_error: existing.isError,
            result: cachedResult,
          },
          internalToolName: existing.toolName,
          taskId: existing.taskId,
          status: existing.status,
          deduplicated: true,
        };
      }
    }

    // 2. Resolve API function name -> internal ToolRegistry name
    const internalToolName = this.schemaConverter.resolveInternalToolName(call.apiFunctionName);
    const tool = internalToolName ? this.toolRegistry.get(internalToolName) : undefined;
    const now = new Date().toISOString();
    const sanitizedArgsJson = JSON.stringify(redactValue(call.rawArguments));

    if (!internalToolName || !tool) {
      const errorPayload = {
        status: "error",
        error: `Unknown or unregistered tool '${redactText(call.apiFunctionName)}'`,
      };
      this.sessionRepository.createToolCall({
        sessionId,
        callId: call.callId,
        taskId: null,
        toolName: internalToolName ?? call.apiFunctionName,
        apiFunctionName: call.apiFunctionName,
        sanitizedArgsJson,
        status: "FAILED",
        isError: true,
        sanitizedResultJson: JSON.stringify(errorPayload),
        createdAt: now,
        updatedAt: now,
      });

      return {
        functionResultStep: {
          type: "function_result",
          call_id: call.callId,
          name: call.apiFunctionName,
          is_error: true,
          result: errorPayload,
        },
        internalToolName: null,
        taskId: null,
        status: "FAILED",
        deduplicated: false,
      };
    }

    // 3. Validate untrusted arguments strictly with Zod before touching TaskManager
    if (
      typeof call.rawArguments !== "object" ||
      call.rawArguments === null ||
      Array.isArray(call.rawArguments)
    ) {
      const errorPayload = {
        status: "validation_error",
        error: "Tool arguments must be a JSON object",
      };
      this.sessionRepository.createToolCall({
        sessionId,
        callId: call.callId,
        taskId: null,
        toolName: internalToolName,
        apiFunctionName: call.apiFunctionName,
        sanitizedArgsJson,
        status: "FAILED",
        isError: true,
        sanitizedResultJson: JSON.stringify(errorPayload),
        createdAt: now,
        updatedAt: now,
      });

      return {
        functionResultStep: {
          type: "function_result",
          call_id: call.callId,
          name: call.apiFunctionName,
          is_error: true,
          result: errorPayload,
        },
        internalToolName,
        taskId: null,
        status: "FAILED",
        deduplicated: false,
      };
    }

    const zodParsed = tool.inputSchema.safeParse(call.rawArguments);
    if (!zodParsed.success) {
      const issues = zodParsed.error.issues.map(
        (i) => `${i.path.join(".") || "(root)"}: ${redactText(i.message)}`,
      );
      const errorPayload = {
        status: "validation_error",
        error: `Invalid arguments for tool '${internalToolName}'`,
        issues,
      };
      this.sessionRepository.createToolCall({
        sessionId,
        callId: call.callId,
        taskId: null,
        toolName: internalToolName,
        apiFunctionName: call.apiFunctionName,
        sanitizedArgsJson,
        status: "FAILED",
        isError: true,
        sanitizedResultJson: JSON.stringify(errorPayload),
        createdAt: now,
        updatedAt: now,
      });

      return {
        functionResultStep: {
          type: "function_result",
          call_id: call.callId,
          name: call.apiFunctionName,
          is_error: true,
          result: errorPayload,
        },
        internalToolName,
        taskId: null,
        status: "FAILED",
        deduplicated: false,
      };
    }

    // 4. Persist IN_PROGRESS record before invoking TaskManager
    this.sessionRepository.createToolCall({
      sessionId,
      callId: call.callId,
      taskId: null,
      toolName: internalToolName,
      apiFunctionName: call.apiFunctionName,
      sanitizedArgsJson,
      status: "IN_PROGRESS",
      isError: false,
      sanitizedResultJson: null,
      createdAt: now,
      updatedAt: now,
    });

    // 5. Dispatch strictly through TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine
    let outcome: Awaited<ReturnType<TaskManager["submitAndRun"]>>;
    try {
      outcome = await this.taskManager.submitAndRun(
        {
          toolName: internalToolName,
          category: tool.category,
          input: zodParsed.data as Record<string, unknown>,
          workingDirectory,
          actor,
          sessionId,
        },
        { externalSignal: signal },
      );
    } catch (error) {
      // Unexpected crash during execution leaves outcome indeterminate — lock against automatic retry
      const errMsg = redactText(error instanceof Error ? error.message : String(error));
      const indeterminatePayload = {
        status: "indeterminate",
        error: `Execution interrupted unexpectedly: ${errMsg}`,
      };
      this.sessionRepository.updateToolCall({
        sessionId,
        callId: call.callId,
        taskId: null,
        toolName: internalToolName,
        apiFunctionName: call.apiFunctionName,
        sanitizedArgsJson,
        status: "INDETERMINATE",
        isError: true,
        sanitizedResultJson: JSON.stringify(indeterminatePayload),
        createdAt: now,
        updatedAt: new Date().toISOString(),
      });
      throw error;
    }

    const isDenied = outcome.task.status === "DENIED";
    const isError = outcome.task.status !== "COMPLETED";
    const persistenceStatus: AgentToolCallPersistenceStatus =
      outcome.task.status === "COMPLETED" ? "COMPLETED" : isDenied ? "DENIED" : "FAILED";

    const stdoutClipped = truncateString(
      redactText(outcome.result?.stdout ?? ""),
      this.maxToolResultChars,
    );
    const stderrClipped = truncateString(
      redactText(outcome.result?.stderr ?? ""),
      this.maxToolResultChars,
    );

    const sanitizedResultPayload: Record<string, unknown> = isDenied
      ? {
          status: "denied",
          taskStatus: outcome.task.status,
          policyLevel: outcome.task.policyLevel,
          reasons: (outcome.deniedReasons ?? ["Blocked by SYNAPSE security policy"]).map((r) =>
            redactText(r),
          ),
        }
      : {
          status: outcome.result?.status ?? "failed",
          taskStatus: outcome.task.status,
          exitCode: outcome.result?.exitCode ?? null,
          stdout: stdoutClipped.text,
          stderr: stderrClipped.text,
          truncated:
            Boolean(outcome.result?.stdoutTruncated) ||
            Boolean(outcome.result?.stderrTruncated) ||
            stdoutClipped.truncated ||
            stderrClipped.truncated,
          ...(outcome.result?.errorMessage
            ? { errorMessage: redactText(outcome.result.errorMessage) }
            : {}),
        };

    this.sessionRepository.updateToolCall({
      sessionId,
      callId: call.callId,
      taskId: outcome.task.id,
      toolName: internalToolName,
      apiFunctionName: call.apiFunctionName,
      sanitizedArgsJson,
      status: persistenceStatus,
      isError,
      sanitizedResultJson: JSON.stringify(sanitizedResultPayload),
      createdAt: now,
      updatedAt: new Date().toISOString(),
    });

    return {
      functionResultStep: {
        type: "function_result",
        call_id: call.callId,
        name: call.apiFunctionName,
        is_error: isError,
        result: sanitizedResultPayload,
      },
      internalToolName,
      taskId: outcome.task.id,
      status: persistenceStatus,
      deduplicated: false,
    };
  }
}
