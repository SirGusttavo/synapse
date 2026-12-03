export type ProjectStatus = "ACTIVE" | "INACTIVE" | "ARCHIVED";

export interface ProjectMetadata {
  tags?: string[];
  stack?: string[];
  repositoryUrl?: string | null;
  defaultBranch?: string | null;
  notes?: string | null;
  extra?: Record<string, string | number | boolean | null>;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  description: string;
  status: ProjectStatus;
  policyFilePath: string | null;
  metadata: ProjectMetadata;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export type WorkItemStatus =
  | "DRAFT"
  | "PLANNING"
  | "READY"
  | "RUNNING"
  | "PAUSED"
  | "BLOCKED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type WorkTaskStatus =
  | "PENDING"
  | "READY"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED"
  | "CANCELLED";

export type WorkPriority = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type WorkTaskAttemptStatus =
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "INTERRUPTED"
  | "CANCELLED";

export interface PlannedStage {
  id: string;
  title: string;
  description: string;
  order: number;
}

export interface PlannedTask {
  key: string;
  stageId: string;
  title: string;
  description: string;
  priority: WorkPriority;
  sequence: number;
  dependencies: string[];
  acceptanceCriteria: string[];
  requiresApproval: boolean;
  approvalReason?: string | null;
  hasSideEffects: boolean;
  impossibleInEnvironment?: boolean;
  impossibleReason?: string | null;
  needsMoreInfo?: boolean;
  missingInfoQuestions?: string[];
  suggestedTools?: string[];
}

export interface WorkPlan {
  version: number;
  strategy: string;
  summary: string;
  stages: PlannedStage[];
  tasks: PlannedTask[];
  completionCriteria: string[];
  risks: string[];
  approvalRequirements: string[];
  impossibleTasks: Array<{ taskKey: string; reason: string }>;
  informationGaps: Array<{ taskKey: string; questions: string[] }>;
  generatedAt: string;
}

export interface WorkTaskResult {
  summary: string;
  outputText?: string;
  data?: Record<string, unknown>;
  sessionId?: string | null;
  providerId?: string | null;
  toolCallsExecuted?: number;
  completedAt: string;
}

export interface WorkTaskError {
  code: string;
  message: string;
  retryable: boolean;
  reconciliationRequired?: boolean;
  details?: Record<string, unknown>;
  occurredAt: string;
}

export interface WorkReport {
  workId: string;
  projectId: string;
  title: string;
  objective: string;
  finalStatus: WorkItemStatus;
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  skippedTasks: number;
  cancelledTasks: number;
  pendingOrBlockedTasks: number;
  summary: string;
  taskSummaries: Array<{
    taskId: string;
    key: string;
    title: string;
    status: WorkTaskStatus;
    attempts: number;
    summary: string | null;
    error: string | null;
  }>;
  completionCriteria: string[];
  generatedAt: string;
}

export interface WorkItemRecord {
  id: string;
  projectId: string;
  title: string;
  objective: string;
  description: string;
  status: WorkItemStatus;
  priority: WorkPriority;
  version: number;
  plan: WorkPlan | null;
  report: WorkReport | null;
  linkedSessionId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  lastActivityAt: string;
}

export interface WorkTaskRecord {
  id: string;
  workId: string;
  planTaskKey: string;
  title: string;
  description: string;
  status: WorkTaskStatus;
  priority: WorkPriority;
  sequence: number;
  dependencies: string[];
  requiresApproval: boolean;
  hasSideEffects: boolean;
  assignedProvider: string | null;
  executionAttempts: number;
  lastAttemptId: string | null;
  result: WorkTaskResult | null;
  error: WorkTaskError | null;
  version: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface WorkTaskAttemptRecord {
  id: string;
  taskId: string;
  workId: string;
  attemptNumber: number;
  providerId: string | null;
  sessionId: string | null;
  status: WorkTaskAttemptStatus;
  idempotencyKey: string;
  result: WorkTaskResult | null;
  error: WorkTaskError | null;
  startedAt: string;
  completedAt: string | null;
}

export type WorkEventType =
  | "WORK_CREATED"
  | "PLANNING_STARTED"
  | "PLAN_APPROVED"
  | "PLAN_FAILED"
  | "WORK_STARTED"
  | "WORK_PAUSED"
  | "WORK_RESUMED"
  | "WORK_BLOCKED"
  | "WORK_COMPLETED"
  | "WORK_FAILED"
  | "WORK_CANCELLED"
  | "TASK_READY"
  | "TASK_STARTED"
  | "APPROVAL_REQUESTED"
  | "APPROVAL_GRANTED"
  | "APPROVAL_DENIED"
  | "TASK_COMPLETED"
  | "TASK_FAILED"
  | "TASK_SKIPPED"
  | "TASK_CANCELLED"
  | "TASK_INTERRUPTED"
  | "TASK_RECONCILED";

export interface WorkEventRecord {
  id: string;
  workId: string;
  taskId: string | null;
  projectId: string;
  eventType: WorkEventType;
  actor: string;
  idempotencyKey: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type MemoryCategory =
  | "PROJECT_OVERVIEW"
  | "PROJECT_STRUCTURE"
  | "TECHNICAL_DECISIONS"
  | "CURRENT_STATE"
  | "ACTIVE_WORK"
  | "COMPLETED_WORK"
  | "KNOWN_ISSUES"
  | "USER_INSTRUCTIONS";

export type MemoryOrigin = "OBSERVED" | "INFERRED" | "USER_PROVIDED";

export type MemoryEntryStatus = "ACTIVE" | "INVALIDATED";

export interface MemoryEntryRecord {
  id: string;
  projectId: string;
  workId: string | null;
  category: MemoryCategory;
  title: string;
  content: string;
  origin: MemoryOrigin;
  sourceRef: string;
  status: MemoryEntryStatus;
  invalidatedReason: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  invalidatedAt: string | null;
}

export interface ContextSectionTrace {
  name: string;
  includedChars: number;
  truncated: boolean;
  itemCount: number;
}

export interface ContextMemorySelectionReason {
  memoryId: string;
  category: MemoryCategory;
  origin: MemoryOrigin;
  title: string;
  score: number;
  reasons: string[];
}

export interface ContextExcludedItem {
  id: string;
  category: string;
  title: string;
  reason: "sensitive_source_ref" | "budget_exceeded" | "invalidated" | "cross_project";
  detail: string;
}

export interface ContextBundle {
  projectId: string;
  workId: string | null;
  taskId: string | null;
  systemInstruction: string;
  projectSummary: string;
  workSummary: string | null;
  taskSummary: string | null;
  relevantMemories: MemoryEntryRecord[];
  previousTaskResults: Array<{
    taskId: string;
    key: string;
    title: string;
    summary: string;
  }>;
  securityConstraints: string[];
  estimatedChars: number;
  maxChars: number;
  includedSections: ContextSectionTrace[];
  truncatedSections: string[];
  selectionReasons?: ContextMemorySelectionReason[];
  excludedItems?: ContextExcludedItem[];
  builtAt: string;
}
