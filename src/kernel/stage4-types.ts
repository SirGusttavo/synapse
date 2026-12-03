// Pure Stage 4 domain contracts: Autonomy, Scheduler, Daemon, Resource Manager,
// Research Engine, Knowledge Pipeline, Learning Intelligence, Daily Briefing & Notifications.
// Zero runtime or module imports allowed (src/kernel/ purity invariant).

// --- Autonomy Governance & Resource Management ---

export type AutonomyMode = "OBSERVE" | "PREPARE" | "EXECUTE";

export interface ProcessLeaseRecord {
  leaseKey: string;
  ownerId: string;
  pid: number;
  hostname: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  metadata: Record<string, unknown>;
}

export type DaemonRunState = "STOPPED" | "STARTING" | "RUNNING" | "PAUSED" | "STOPPING" | "ERROR";

export interface DaemonStateRecord {
  id: string;
  pid: number | null;
  state: DaemonRunState;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  stoppedAt: string | null;
  autonomyMode: AutonomyMode;
  activeRuns: number;
  lastError: string | null;
  metadata: Record<string, unknown>;
}

export interface ResourceLimitsConfig {
  maxConcurrentJobs: number;
  maxJobDurationMs: number;
  maxRetries: number;
  maxDownloadBytes: number;
  maxDailyTokens: number;
  allowedStartHour: number; // 0..23 local time
  allowedEndHour: number; // 0..23 local time (inclusive; 0..23 = always allowed)
  allowedProviders: string[]; // empty = local providers only
  allowPaidProviders: boolean; // default false
  autoPauseOnLimit: boolean;
  updatedAt: string;
}

export interface ResourceUsageRecord {
  id: string;
  jobId: string | null;
  workId: string | null;
  providerId: string | null;
  category: "SCHEDULER" | "RESEARCH" | "KNOWLEDGE" | "LEARNING" | "WORK" | "BRIEFING";
  durationMs: number;
  downloadBytes: number;
  tokensUsed: number;
  estimatedCostUsd: number;
  cpuPercent: number | null;
  memoryRssMb: number;
  recordedAt: string;
}

export interface ResourceUsageSnapshot {
  capturedAt: string;
  cpuLoad1m: number;
  memoryRssMb: number;
  systemFreeMemMb: number;
  systemTotalMemMb: number;
  activeConcurrentJobs: number;
  tokensUsedToday: number;
  downloadBytesToday: number;
  estimatedCostTodayUsd: number;
  limits: ResourceLimitsConfig;
  withinAllowedWindow: boolean;
  autoPaused: boolean;
  pauseReason: string | null;
}

// --- Persistent Scheduler ---

export type ScheduleKind = "ONCE" | "INTERVAL" | "DAILY" | "WEEKLY" | "EVENT";
export type MissedRunPolicy = "SKIP" | "RUN_ONCE" | "RUN_IF_RELEVANT" | "REQUIRE_APPROVAL";
export type ScheduleStatus = "ACTIVE" | "PAUSED" | "DISABLED" | "COMPLETED";
export type ScheduleJobKind =
  | "WORK_PLAN"
  | "KNOWLEDGE_RADAR"
  | "DAILY_BRIEFING"
  | "LEARNING_REVIEW";

export interface ScheduleRecord {
  id: string;
  name: string;
  objective: string;
  jobKind: ScheduleJobKind;
  scheduleKind: ScheduleKind;
  status: ScheduleStatus;
  projectId: string | null;
  autonomyMode: AutonomyMode;
  allowedProviderId: string | null;
  approvalPolicy: "AUTO_IN_MODE" | "ALWAYS_APPROVE" | "APPROVE_ON_MUTATION";
  missedRunPolicy: MissedRunPolicy;
  timezone: string;
  intervalMinutes: number | null;
  timeOfDay: string | null; // "HH:MM"
  dayOfWeek: number | null; // 0 (Sun) .. 6 (Sat)
  runAt: string | null; // ISO timestamp for ONCE
  eventTrigger: string | null;
  maxDurationMs: number;
  maxRetries: number;
  payload: Record<string, unknown>;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: ScheduleRunStatus | null;
  createdAt: string;
  updatedAt: string;
}

export type ScheduleRunStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED"
  | "WAITING_APPROVAL"
  | "CANCELLED";

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  idempotencyKey: string;
  scheduledFor: string;
  status: ScheduleRunStatus;
  attempt: number;
  workId: string | null;
  leaseOwner: string | null;
  summary: string | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
}

// --- Research Engine & Sources ---

export type SourceType =
  | "RSS"
  | "ATOM"
  | "OFFICIAL_DOCS"
  | "TECH_BLOG"
  | "GITHUB_REPO"
  | "YOUTUBE_CHANNEL"
  | "YOUTUBE_PLAYLIST"
  | "URL"
  | "USER_DOCUMENT";

export type SourceStatus = "ACTIVE" | "PAUSED" | "ERROR";

export interface SourceErrorEntry {
  at: string;
  message: string;
}

export interface ResearchSourceRecord {
  id: string;
  name: string;
  url: string;
  category: string;
  type: SourceType;
  pollIntervalMinutes: number;
  status: SourceStatus;
  lastCheckedAt: string | null;
  config: Record<string, unknown>;
  errorHistory: SourceErrorEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface ResearchTopicRecord {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  knowledgeLevel: "BEGINNER" | "INTERMEDIATE" | "ADVANCED";
  objectives: string[];
  sourceIds: string[];
  priority: "LOW" | "MEDIUM" | "HIGH";
  pollIntervalMinutes: number;
  status: "ACTIVE" | "PAUSED";
  createdAt: string;
  updatedAt: string;
}

export type ContentAccessMode =
  | "METADATA_ONLY"
  | "TRANSCRIPT_ANALYZED"
  | "AUDIOVISUAL_PROCESSED"
  | "DOCUMENT_TEXT"
  | "INACCESSIBLE";

export interface DiscoveredItemRecord {
  id: string;
  sourceId: string;
  topicIds: string[];
  externalId: string;
  canonicalUrl: string;
  title: string;
  author: string | null;
  publishedAt: string | null;
  contentAccessMode: ContentAccessMode;
  rawExcerpt: string;
  contentHash: string;
  relevanceScore: number;
  status: "DISCOVERED" | "INGESTED" | "SKIPPED" | "FAILED";
  knowledgeItemId: string | null;
  metadata: Record<string, unknown>;
  discoveredAt: string;
}

// --- Knowledge Pipeline & Store ---

export interface KnowledgeReference {
  label: string;
  url: string;
  timecode?: string;
}

export interface KnowledgeExtraction {
  summary: string;
  mainSubject: string;
  concepts: string[];
  technologies: string[];
  examples: string[];
  prerequisites: string[];
  practicalApplications: string[];
  keyPoints: string[];
  limitations: string[];
  references: KnowledgeReference[];
  sourceFacts: string[];
  modelInterpretations: string[];
}

export interface KnowledgeItemRecord {
  id: string;
  sourceId: string | null;
  discoveredItemId: string | null;
  canonicalUrl: string;
  title: string;
  author: string | null;
  sourceType: SourceType;
  contentAccessMode: ContentAccessMode;
  publishedAt: string | null;
  analyzedAt: string;
  contentHash: string;
  version: number;
  rawTextExcerpt: string;
  extraction: KnowledgeExtraction;
  topicIds: string[];
  relevanceScore: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeVersionRecord {
  id: string;
  knowledgeItemId: string;
  version: number;
  contentHash: string;
  summary: string;
  analyzedAt: string;
}

export interface KnowledgeRelationRecord {
  id: string;
  fromItemId: string;
  toItemId: string;
  relationType: "RELATED_CONCEPT" | "PREREQUISITE" | "UPDATES" | "SAME_TOPIC";
  sharedTerms: string[];
  createdAt: string;
}

export interface KnowledgeSearchHit {
  item: KnowledgeItemRecord;
  rank: number;
  matchedSnippet: string;
}

// --- Learning Intelligence ---

export type CompetencyStatus =
  | "IDENTIFIED"
  | "CONSULTED"
  | "STUDIED"
  | "EXERCISE_STARTED"
  | "EXERCISE_COMPLETED"
  | "EVALUATED"
  | "DEMONSTRATED";

export interface LearningGoalRecord {
  id: string;
  title: string;
  description: string;
  currentLevel: "BEGINNER" | "INTERMEDIATE" | "ADVANCED";
  targetLevel: "INTERMEDIATE" | "ADVANCED" | "EXPERT";
  deadline: string | null;
  weeklyHours: number;
  priority: "LOW" | "MEDIUM" | "HIGH";
  successCriteria: string[];
  topicIds: string[];
  status: "ACTIVE" | "PAUSED" | "COMPLETED";
  createdAt: string;
  updatedAt: string;
}

export interface StudyModuleRecord {
  id: string;
  planId: string;
  sequence: number;
  title: string;
  objectives: string[];
  prerequisites: string[];
  estimatedHours: number;
  isEstimate: true;
  deliverables: string[];
  evaluationCriteria: string[];
  knowledgeItemIds: string[];
  status: "NOT_STARTED" | "IN_PROGRESS" | "NEEDS_REVIEW" | "COMPLETED";
}

export interface StudyPlanRecord {
  id: string;
  goalId: string;
  version: number;
  title: string;
  summary: string;
  totalEstimatedHours: number;
  estimateDisclaimer: string;
  modules: StudyModuleRecord[];
  createdAt: string;
  updatedAt: string;
}

export type ExerciseKind =
  | "CONCEPTUAL"
  | "SQL"
  | "LOGIC"
  | "PYTHON"
  | "CASE_STUDY"
  | "PRACTICAL_PROJECT"
  | "REVIEW";

export interface StudyExerciseRecord {
  id: string;
  goalId: string;
  moduleId: string;
  knowledgeItemId: string | null;
  kind: ExerciseKind;
  difficulty: "EASY" | "MEDIUM" | "HARD";
  prompt: string;
  expectedKeywords: string[];
  rubric: string[];
  referenceSolution: string;
  status: "PENDING" | "IN_PROGRESS" | "SUBMITTED" | "PASSED" | "NEEDS_REVIEW";
  createdAt: string;
}

export interface ExerciseSubmissionRecord {
  id: string;
  exerciseId: string;
  answer: string;
  score: number; // 0..100
  passed: boolean;
  feedback: string;
  missingConcepts: string[];
  submittedAt: string;
}

export interface LearningProgressRecord {
  id: string;
  goalId: string;
  moduleId: string | null;
  knowledgeItemId: string | null;
  concept: string;
  status: CompetencyStatus;
  evidence: string;
  updatedAt: string;
}

export interface LearningAdaptationRecord {
  id: string;
  goalId: string;
  planId: string;
  triggerExerciseId: string | null;
  action:
    | "ADD_REVIEW"
    | "INSERT_EXERCISES"
    | "REORDER_MODULES"
    | "SUGGEST_ALTERNATIVE"
    | "REINFORCE_PREREQUISITES";
  reason: string;
  changesSummary: string;
  createdAt: string;
}

// --- Daily Briefing & Notification Center ---

export interface BriefingEntry {
  title: string;
  detail: string;
  sourceUrl?: string | null;
  entityId?: string | null;
  entityType?: "work" | "knowledge" | "source" | "goal" | "approval" | "schedule";
}

export interface DailyBriefingSections {
  discoveries: BriefingEntry[];
  knowledge: BriefingEntry[];
  studies: BriefingEntry[];
  projects: BriefingEntry[];
  opportunities: BriefingEntry[];
  attentionNeeded: BriefingEntry[];
  nextSteps: string[];
}

export interface DailyBriefingRecord {
  id: string;
  periodStart: string;
  periodEnd: string;
  title: string;
  sections: DailyBriefingSections;
  markdown: string;
  warnings: string[];
  createdAt: string;
}

export type NotificationPriority = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type NotificationKind =
  | "NEW_MATERIAL"
  | "WORK_COMPLETED"
  | "EXECUTION_FAILED"
  | "PROVIDER_UNAVAILABLE"
  | "APPROVAL_REQUIRED"
  | "DAILY_BRIEFING"
  | "STUDY_PLAN_UPDATED"
  | "RESOURCE_LIMIT";

export interface NotificationRecord {
  id: string;
  kind: NotificationKind;
  priority: NotificationPriority;
  title: string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  sourceUrl: string | null;
  read: boolean;
  dismissed: boolean;
  createdAt: string;
}

export interface NotificationPreferences {
  minPriority: NotificationPriority;
  mutedKinds: NotificationKind[];
  externalOptIn: boolean; // default false — external notifications require explicit opt-in
  updatedAt: string;
}
