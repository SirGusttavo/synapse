import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/errors.js";

export type AgentSessionStatus = "ACTIVE" | "COMPLETED" | "FAILED" | "ABORTED" | "LIMIT_EXCEEDED";

export type AgentProtocolStepType =
  | "user_input"
  | "thought"
  | "function_call"
  | "function_result"
  | "model_output";

export type AgentToolCallPersistenceStatus =
  | "IN_PROGRESS"
  | "COMPLETED"
  | "FAILED"
  | "DENIED"
  | "INDETERMINATE";

export interface AgentSessionRecord {
  id: string;
  provider: string;
  model: string;
  workspaceDir: string;
  status: AgentSessionStatus;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalThoughtTokens: number;
  totalTokens: number;
  iterationCount: number;
  toolCallCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AgentStepRecord {
  id: string;
  sessionId: string;
  sequence: number;
  cycleId: number;
  stepType: AgentProtocolStepType;
  payloadJson: string;
  estimatedChars: number;
  createdAt: string;
}

export interface AgentToolCallRecord {
  sessionId: string;
  callId: string;
  taskId: string | null;
  toolName: string;
  apiFunctionName: string;
  sanitizedArgsJson: string;
  status: AgentToolCallPersistenceStatus;
  isError: boolean;
  sanitizedResultJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ISessionRepository {
  createSession(session: AgentSessionRecord): void;
  updateSession(session: AgentSessionRecord): void;
  findSessionById(id: string): AgentSessionRecord | null;
  listRecentSessions(limit?: number): AgentSessionRecord[];
  deleteSession(id: string): boolean;
  appendSteps(steps: readonly AgentStepRecord[]): void;
  listSessionSteps(sessionId: string): AgentStepRecord[];
  findToolCall(sessionId: string, callId: string): AgentToolCallRecord | null;
  listSessionToolCalls(sessionId: string): AgentToolCallRecord[];
  createToolCall(record: AgentToolCallRecord): void;
  updateToolCall(record: AgentToolCallRecord): void;
  markInProgressToolCallsIndeterminate(sessionId: string): number;
}

interface SessionRow {
  id: string;
  provider: string;
  model: string;
  workspace_dir: string;
  status: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_thought_tokens: number;
  total_tokens: number;
  iteration_count: number;
  tool_call_count: number;
  created_at: string;
  updated_at: string;
}

interface StepRow {
  id: string;
  session_id: string;
  sequence: number;
  cycle_id: number;
  step_type: string;
  payload_json: string;
  estimated_chars: number;
  created_at: string;
}

interface ToolCallRow {
  session_id: string;
  call_id: string;
  task_id: string | null;
  tool_name: string;
  api_function_name: string;
  sanitized_args_json: string;
  status: string;
  is_error: number;
  sanitized_result_json: string | null;
  created_at: string;
  updated_at: string;
}

function mapRowToSession(row: SessionRow): AgentSessionRecord {
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    workspaceDir: row.workspace_dir,
    status: row.status as AgentSessionStatus,
    totalInputTokens: row.total_input_tokens,
    totalOutputTokens: row.total_output_tokens,
    totalThoughtTokens: row.total_thought_tokens,
    totalTokens: row.total_tokens,
    iterationCount: row.iteration_count,
    toolCallCount: row.tool_call_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRowToStep(row: StepRow): AgentStepRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    sequence: row.sequence,
    cycleId: row.cycle_id,
    stepType: row.step_type as AgentProtocolStepType,
    payloadJson: row.payload_json,
    estimatedChars: row.estimated_chars,
    createdAt: row.created_at,
  };
}

function mapRowToToolCall(row: ToolCallRow): AgentToolCallRecord {
  return {
    sessionId: row.session_id,
    callId: row.call_id,
    taskId: row.task_id,
    toolName: row.tool_name,
    apiFunctionName: row.api_function_name,
    sanitizedArgsJson: row.sanitized_args_json,
    status: row.status as AgentToolCallPersistenceStatus,
    isError: row.is_error === 1,
    sanitizedResultJson: row.sanitized_result_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SqliteSessionRepository implements ISessionRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public createSession(session: AgentSessionRecord): void {
    try {
      this.db
        .prepare(
          `INSERT INTO agent_sessions (
            id, provider, model, workspace_dir, status,
            total_input_tokens, total_output_tokens, total_thought_tokens, total_tokens,
            iteration_count, tool_call_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          session.provider,
          session.model,
          session.workspaceDir,
          session.status,
          session.totalInputTokens,
          session.totalOutputTokens,
          session.totalThoughtTokens,
          session.totalTokens,
          session.iterationCount,
          session.toolCallCount,
          session.createdAt,
          session.updatedAt,
        );
    } catch (error) {
      throw new StorageError(`Failed to create agent session ${session.id}`, {
        details: { sessionId: session.id },
        cause: error,
      });
    }
  }

  public updateSession(session: AgentSessionRecord): void {
    try {
      this.db
        .prepare(
          `UPDATE agent_sessions SET
            provider = ?,
            model = ?,
            status = ?,
            total_input_tokens = ?,
            total_output_tokens = ?,
            total_thought_tokens = ?,
            total_tokens = ?,
            iteration_count = ?,
            tool_call_count = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          session.provider,
          session.model,
          session.status,
          session.totalInputTokens,
          session.totalOutputTokens,
          session.totalThoughtTokens,
          session.totalTokens,
          session.iterationCount,
          session.toolCallCount,
          session.updatedAt,
          session.id,
        );
    } catch (error) {
      throw new StorageError(`Failed to update agent session ${session.id}`, {
        details: { sessionId: session.id },
        cause: error,
      });
    }
  }

  public findSessionById(id: string): AgentSessionRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as
        | SessionRow
        | undefined;
      return row ? mapRowToSession(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to find agent session ${id}`, {
        details: { sessionId: id },
        cause: error,
      });
    }
  }

  public listRecentSessions(limit = 20): AgentSessionRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM agent_sessions ORDER BY updated_at DESC LIMIT ?")
        .all(limit) as unknown as SessionRow[];
      return rows.map(mapRowToSession);
    } catch (error) {
      throw new StorageError("Failed to list agent sessions", { cause: error });
    }
  }

  public deleteSession(id: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM agent_sessions WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    } catch (error) {
      throw new StorageError(`Failed to delete agent session ${id}`, {
        details: { sessionId: id },
        cause: error,
      });
    }
  }

  public appendSteps(steps: readonly AgentStepRecord[]): void {
    if (steps.length === 0) {
      return;
    }

    const stmt = this.db.prepare(
      `INSERT INTO agent_steps (
        id, session_id, sequence, cycle_id, step_type, payload_json, estimated_chars, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    this.db.exec("BEGIN");
    try {
      for (const step of steps) {
        stmt.run(
          step.id,
          step.sessionId,
          step.sequence,
          step.cycleId,
          step.stepType,
          step.payloadJson,
          step.estimatedChars,
          step.createdAt,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw new StorageError("Failed to append agent protocol steps", { cause: error });
    }
  }

  public listSessionSteps(sessionId: string): AgentStepRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM agent_steps WHERE session_id = ? ORDER BY sequence ASC")
        .all(sessionId) as unknown as StepRow[];
      return rows.map(mapRowToStep);
    } catch (error) {
      throw new StorageError(`Failed to list steps for session ${sessionId}`, {
        details: { sessionId },
        cause: error,
      });
    }
  }

  public findToolCall(sessionId: string, callId: string): AgentToolCallRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM agent_tool_calls WHERE session_id = ? AND call_id = ?")
        .get(sessionId, callId) as ToolCallRow | undefined;
      return row ? mapRowToToolCall(row) : null;
    } catch (error) {
      throw new StorageError(`Failed to query tool call ${callId} in session ${sessionId}`, {
        details: { sessionId, callId },
        cause: error,
      });
    }
  }

  public listSessionToolCalls(sessionId: string): AgentToolCallRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM agent_tool_calls WHERE session_id = ? ORDER BY created_at ASC")
        .all(sessionId) as unknown as ToolCallRow[];
      return rows.map(mapRowToToolCall);
    } catch (error) {
      throw new StorageError(`Failed to list tool calls for session ${sessionId}`, {
        details: { sessionId },
        cause: error,
      });
    }
  }

  public createToolCall(record: AgentToolCallRecord): void {
    try {
      this.db
        .prepare(
          `INSERT INTO agent_tool_calls (
            session_id, call_id, task_id, tool_name, api_function_name,
            sanitized_args_json, status, is_error, sanitized_result_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.sessionId,
          record.callId,
          record.taskId,
          record.toolName,
          record.apiFunctionName,
          record.sanitizedArgsJson,
          record.status,
          record.isError ? 1 : 0,
          record.sanitizedResultJson,
          record.createdAt,
          record.updatedAt,
        );
    } catch (error) {
      throw new StorageError(`Failed to create tool call record ${record.callId}`, {
        details: { sessionId: record.sessionId, callId: record.callId },
        cause: error,
      });
    }
  }

  public updateToolCall(record: AgentToolCallRecord): void {
    try {
      this.db
        .prepare(
          `UPDATE agent_tool_calls SET
            task_id = ?,
            status = ?,
            is_error = ?,
            sanitized_result_json = ?,
            updated_at = ?
          WHERE session_id = ? AND call_id = ?`,
        )
        .run(
          record.taskId,
          record.status,
          record.isError ? 1 : 0,
          record.sanitizedResultJson,
          record.updatedAt,
          record.sessionId,
          record.callId,
        );
    } catch (error) {
      throw new StorageError(`Failed to update tool call record ${record.callId}`, {
        details: { sessionId: record.sessionId, callId: record.callId },
        cause: error,
      });
    }
  }

  public markInProgressToolCallsIndeterminate(sessionId: string): number {
    try {
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE agent_tool_calls
           SET status = 'INDETERMINATE', updated_at = ?
           WHERE session_id = ? AND status = 'IN_PROGRESS'`,
        )
        .run(now, sessionId);
      return Number(res.changes);
    } catch (error) {
      throw new StorageError(
        `Failed to mark interrupted tool calls indeterminate for session ${sessionId}`,
        { details: { sessionId }, cause: error },
      );
    }
  }
}
