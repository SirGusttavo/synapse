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
  MIGRATION_007_STAGE3_WORKSPACE,
  MIGRATION_008_AUTONOMY_SCHEDULER,
  MIGRATION_009_RESEARCH_KNOWLEDGE,
  MIGRATION_010_LEARNING_INTELLIGENCE,
  MIGRATION_011_BRIEFINGS_NOTIFICATIONS,
  type Migration,
} from "./migrations/index.js";
export {
  type ApprovalQueryFilter,
  type IApprovalRepository,
  SqliteApprovalRepository,
} from "./repositories/approval-repository.js";
export {
  type AuditQueryFilter,
  type IAuditRepository,
  SqliteAuditRepository,
} from "./repositories/audit-repository.js";
export {
  SqliteBriefingRepository,
  SqliteNotificationRepository,
} from "./repositories/briefing-repository.js";
export {
  type ICredentialMetadataRepository,
  SqliteCredentialMetadataRepository,
} from "./repositories/credential-metadata-repository.js";
export {
  SqliteKnowledgeRepository,
  SqliteResearchRepository,
} from "./repositories/knowledge-repository.js";
export { SqliteLearningRepository } from "./repositories/learning-repository.js";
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
  type IProviderConfigRepository,
  SqliteProviderConfigRepository,
} from "./repositories/provider-config-repository.js";
export {
  SqliteLeaseRepository,
  SqliteResourceRepository,
  SqliteSchedulerRepository,
} from "./repositories/scheduler-repository.js";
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
