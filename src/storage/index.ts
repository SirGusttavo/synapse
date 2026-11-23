export {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  enforceRestrictiveDirectoryPermissions,
  enforceRestrictiveFilePermissions,
  isSqliteBusyError,
  SynapseDatabase,
  type SynapseDatabaseOptions,
} from "./database.js";
export {
  ALL_MIGRATIONS,
  MIGRATION_001_INITIAL,
  MIGRATION_002_AGENT_SESSIONS,
  MIGRATION_003_SESSION_INDEXES,
  MIGRATION_004_PROJECTS,
  MIGRATION_005_WORK_MANAGEMENT,
  MIGRATION_006_MEMORY_STORE,
  type Migration,
} from "./migrations/index.js";
export {
  type AuditQueryFilter,
  type IAuditRepository,
  SqliteAuditRepository,
} from "./repositories/audit-repository.js";
export {
  type IMemoryRepository,
  type MemoryQueryFilter,
  SqliteMemoryRepository,
} from "./repositories/memory-repository.js";
export {
  type IProjectRepository,
  type ProjectListFilter,
  SqliteProjectRepository,
} from "./repositories/project-repository.js";
export {
  type AgentProtocolStepType,
  type AgentSessionRecord,
  type AgentSessionStatus,
  type AgentStepRecord,
  type AgentToolCallPersistenceStatus,
  type AgentToolCallRecord,
  type ISessionRepository,
  SqliteSessionRepository,
} from "./repositories/session-repository.js";
export { type ITaskRepository, SqliteTaskRepository } from "./repositories/task-repository.js";
export {
  type AppendWorkEventResult,
  type FinishTaskAttemptInput,
  type IWorkRepository,
  type SavePlanAndTasksInput,
  SqliteWorkRepository,
  type StartTaskAttemptInput,
  type StartTaskAttemptOutcome,
  type TransitionTaskStatusInput,
  type TransitionWorkStatusInput,
  type WorkListFilter,
} from "./repositories/work-repository.js";
export {
  assertValidWorkItemTransition,
  assertValidWorkTaskTransition,
  isValidWorkItemTransition,
  isValidWorkTaskTransition,
  SATISFIED_DEPENDENCY_STATUSES,
  TERMINAL_WORK_ITEM_STATUSES,
  TERMINAL_WORK_TASK_STATUSES,
  VALID_WORK_ITEM_TRANSITIONS,
  VALID_WORK_TASK_TRANSITIONS,
} from "./repositories/work-state-machine.js";
