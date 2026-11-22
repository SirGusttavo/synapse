import crypto from "node:crypto";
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
  structuredData?: Record<string, unknown>;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates, recursively redacts and bounds `ExecutionResult.data` against `maxChars`
 * before persisting in SQLite or returning to the model in `function_result.result.data`.
 */
function sanitizeAndBoundStructuredData(
  rawData: unknown,
  maxChars: number,
): { data?: Record<string, unknown>; dataTruncated: boolean } {
  if (!isPlainRecord(rawData)) {
    return { dataTruncated: false };
  }

  const redacted = redactValue(rawData);
  if (!isPlainRecord(redacted)) {
    return { dataTruncated: false };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(redacted) ?? "{}";
  } catch {
    return {
      data: { _error: "Unserializable structured tool data omitted" },
      dataTruncated: true,
    };
  }

  if (serialized.length <= maxChars) {
    return { data: redacted, dataTruncated: false };
  }

  return {
    data: {
      _truncated: true,
      originalChars: serialized.length,
      preview: `${serialized.slice(0, maxChars)}...[TRUNCATED_FOR_CONTEXT_BUDGET]`,
    },
    dataTruncated: true,
  };
}

/**
 * Recursively canonicalizes a JSON-compatible value by sorting object keys
 * lexicographically without applying redaction.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const val = record[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val);
    }
  }
  return sorted;
}

/**
 * Computes the SHA-256 hex digest of recursively canonicalized arguments in memory
 * BEFORE any redaction is applied. Only the 64-character hex digest is persisted in
 * `agent_tool_calls.args_digest`:
 * 1. Sensitive arguments are never stored in plaintext in the idempotency ledger.
 * 2. Two distinct sensitive arguments that would produce the same redacted text
 *    still produce distinct SHA-256 digests and are rejected on `call_id` collision.
 */
export function computeToolCallArgsDigest(argumentsValue: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(argumentsValue)) ?? "null";
  return crypto.createHash("sha256").update(canonicalJson, "utf8").digest("hex");
}

/**
 * Enforces the mandatory security chain for all model tool calls:
 * GeminiProvider -> AgentLoop -> ToolCallDispatcher -> TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine.
 *
 * Also enforces persistent deduplication with strict SHA-256 payload binding
 * (tool name + canonical validated pre-redaction arguments) and blocks automatic
 * re-execution of interrupted tool calls whose outcome is INDETERMINATE.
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

    // 1. Resolve API function name -> internal ToolRegistry name & validate arguments with Zod in memory
    const internalToolName = this.schemaConverter.resolveInternalToolName(call.apiFunctionName);
    const tool = internalToolName ? this.toolRegistry.get(internalToolName) : undefined;
    const isPlainObjectArgs =
      typeof call.rawArguments === "object" &&
      call.rawArguments !== null &&
      !Array.isArray(call.rawArguments);

    const zodParsed =
      tool && isPlainObjectArgs ? tool.inputSchema.safeParse(call.rawArguments) : undefined;

    // Compute SHA-256 digest in memory over the validated pre-redaction arguments (or raw arguments if validation failed)
    const argsDigest = computeToolCallArgsDigest(
      zodParsed?.success ? zodParsed.data : call.rawArguments,
    );

    // 2. Check persistent deduplication, SHA-256 payload identity binding & indeterminate execution guard
    const existing = this.sessionRepository.findToolCall(sessionId, call.callId);
    if (existing) {
      // Reject call_id reuse if tool name or pre-redaction SHA-256 arguments digest differ from original call
      if (existing.apiFunctionName !== call.apiFunctionName || existing.argsDigest !== argsDigest) {
        const mismatchPayload = {
          status: "call_id_payload_mismatch",
          error: `Rejected tool call: call_id '${redactText(call.callId)}' was already used in this session with a different tool name or arguments.`,
        };
        return {
          functionResultStep: {
            type: "function_result",
            call_id: call.callId,
            name: call.apiFunctionName,
            is_error: true,
            result: mismatchPayload,
          },
          internalToolName: null,
          taskId: null,
          status: "FAILED",
          deduplicated: false,
        };
      }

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
        const cachedStructuredData = isPlainRecord(cachedResult.data)
          ? cachedResult.data
          : undefined;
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
          ...(cachedStructuredData !== undefined ? { structuredData: cachedStructuredData } : {}),
        };
      }
    }

    const now = new Date().toISOString();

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
        argsDigest,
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

    // 3. Enforce strict Zod argument validation before touching TaskManager
    if (!isPlainObjectArgs) {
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
        argsDigest,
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

    if (!zodParsed?.success) {
      const issues = (zodParsed?.error.issues ?? []).map(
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
        argsDigest,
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

    // 4. Persist IN_PROGRESS record (with only the SHA-256 argsDigest) before invoking TaskManager
    this.sessionRepository.createToolCall({
      sessionId,
      callId: call.callId,
      taskId: null,
      toolName: internalToolName,
      apiFunctionName: call.apiFunctionName,
      argsDigest,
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
      try {
        this.sessionRepository.updateToolCall({
          sessionId,
          callId: call.callId,
          taskId: null,
          toolName: internalToolName,
          apiFunctionName: call.apiFunctionName,
          argsDigest,
          status: "INDETERMINATE",
          isError: true,
          sanitizedResultJson: JSON.stringify(indeterminatePayload),
          createdAt: now,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        try {
          this.sessionRepository.markInProgressToolCallsIndeterminate(sessionId);
        } catch {
          // Row remains IN_PROGRESS in SQLite, which also blocks automatic re-execution
        }
      }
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
    const boundedData = isDenied
      ? { data: undefined, dataTruncated: false }
      : sanitizeAndBoundStructuredData(outcome.result?.data, this.maxToolResultChars);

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
            stderrClipped.truncated ||
            boundedData.dataTruncated,
          ...(boundedData.data !== undefined ? { data: boundedData.data } : {}),
          ...(boundedData.dataTruncated ? { dataTruncated: true } : {}),
          ...(outcome.result?.errorMessage
            ? { errorMessage: redactText(outcome.result.errorMessage) }
            : {}),
        };

    try {
      this.sessionRepository.updateToolCall({
        sessionId,
        callId: call.callId,
        taskId: outcome.task.id,
        toolName: internalToolName,
        apiFunctionName: call.apiFunctionName,
        argsDigest,
        status: persistenceStatus,
        isError,
        sanitizedResultJson: JSON.stringify(sanitizedResultPayload),
        createdAt: now,
        updatedAt: new Date().toISOString(),
      });
    } catch (persistenceError) {
      // Side effect already executed; lock row as INDETERMINATE (or leave IN_PROGRESS) so it is never re-run
      try {
        this.sessionRepository.markInProgressToolCallsIndeterminate(sessionId);
      } catch {
        // Row remains IN_PROGRESS, which also prevents automatic re-execution
      }
      throw persistenceError;
    }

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
      ...(boundedData.data !== undefined ? { structuredData: boundedData.data } : {}),
    };
  }
}
