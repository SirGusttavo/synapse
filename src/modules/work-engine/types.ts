import type {
  ContextBundle,
  ProjectRecord,
  WorkEventRecord,
  WorkItemRecord,
  WorkPriority,
  WorkReport,
  WorkTaskAttemptRecord,
  WorkTaskRecord,
} from "../../kernel/work-types.js";

export interface WorkTaskExecutionRequest {
  project: ProjectRecord;
  work: WorkItemRecord;
  task: WorkTaskRecord;
  attempt: WorkTaskAttemptRecord;
  contextBundle: ContextBundle;
  providerId?: string;
  model?: string;
  maxIterations?: number;
  signal?: AbortSignal;
}

export type WorkTaskExecutionOutcome =
  | {
      status: "completed";
      summary: string;
      outputText?: string;
      data?: Record<string, unknown>;
      sessionId?: string | null;
      providerId?: string | null;
      toolCallsExecuted?: number;
      observedEvidence?: boolean;
    }
  | {
      status: "failed";
      code: string;
      message: string;
      retryable: boolean;
      reconciliationRequired?: boolean;
      sessionId?: string | null;
      providerId?: string | null;
      details?: Record<string, unknown>;
    }
  | {
      status: "interrupted";
      reason: string;
      hasUncertainSideEffects: boolean;
      sessionId?: string | null;
      providerId?: string | null;
    };

export interface IWorkTaskExecutor {
  readonly id: string;
  executeTask(request: WorkTaskExecutionRequest): Promise<WorkTaskExecutionOutcome>;
}

export interface CreateWorkInput {
  id?: string;
  projectId: string;
  title: string;
  objective: string;
  description?: string;
  priority?: WorkPriority;
  actor?: string;
  metadata?: Record<string, unknown>;
}

export interface PlanWorkOptions {
  strategyId?: string;
  constraints?: string[];
  availableCapabilities?: string[];
  actor?: string;
  maxContextChars?: number;
}

export interface RunWorkOptions {
  actor?: string;
  providerId?: string;
  model?: string;
  maxTasks?: number;
  maxIterationsPerTask?: number;
  maxContextChars?: number;
  interactiveApproval?: boolean;
  signal?: AbortSignal;
}

export interface WorkStatusSnapshot {
  work: WorkItemRecord;
  tasks: WorkTaskRecord[];
  events: WorkEventRecord[];
  attemptsByTaskId: Record<string, WorkTaskAttemptRecord[]>;
  report: WorkReport;
}
