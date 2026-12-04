import type { ContentAccessMode, KnowledgeItemRecord } from "./stage4-types.js";

// ============================================================================
// FRENTE A — LOCAL AI INTELLIGENCE & PROVIDER ROUTER
// ============================================================================

export type ModelTaskProfile =
  | "CLASSIFICATION"
  | "STRUCTURED_EXTRACTION"
  | "SUMMARIZATION"
  | "COMPLEX_PLANNING"
  | "CODE_ANALYSIS"
  | "EXERCISE_GENERATION"
  | "DEEP_RESEARCH"
  | "EMBEDDINGS";

export interface ModelRouteRuleRecord {
  profile: ModelTaskProfile;
  preferredProviderId: string | null;
  preferredModel: string | null;
  fallbackProviderIds: string[];
  requireStructuredOutput: boolean;
  requireToolCalling: boolean;
  requireStreaming: boolean;
  requireEmbeddings: boolean;
  minContextTokens: number | null;
  maxLatencyMs: number | null;
  updatedAt: string;
}

export interface ModelRouteDecision {
  profile: ModelTaskProfile;
  providerId: string | null;
  model: string | null;
  strategy: "LOCAL_LLM" | "DETERMINISTIC_FALLBACK";
  locality: "local" | "cloud" | "hybrid" | "offline";
  reason: string;
  paidProviderBlocked: boolean;
  candidatesEvaluated: Array<{
    providerId: string;
    model: string | null;
    eligible: boolean;
    reason: string;
  }>;
  decidedAt: string;
}

export interface ModelTelemetryRecord {
  id: string;
  profile: ModelTaskProfile;
  providerId: string;
  model: string;
  workId: string | null;
  success: boolean;
  invalidOutput: boolean;
  cancelled: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
  recordedAt: string;
}

export interface ModelPerformanceSummary {
  providerId: string;
  model: string;
  profile: ModelTaskProfile;
  totalCalls: number;
  successRate: number;
  invalidOutputRate: number;
  avgLatencyMs: number;
  totalTokens: number;
}

export interface LlmStreamChunkEvent {
  streamId: string;
  providerId: string;
  model: string;
  profile: ModelTaskProfile;
  delta: string;
  done: boolean;
  cancelled: boolean;
  error?: string;
  timestamp: string;
}

// ============================================================================
// FRENTE B — AUDIOVISUAL INTELLIGENCE & WHISPER LOCAL
// ============================================================================

export type AudioMediaFormat = "mp3" | "wav" | "mp4" | "webm" | "m4a" | "ogg" | "flac";

export type WhisperEngineKind = "whisper.cpp" | "faster-whisper" | "openai-whisper" | "custom";

export interface WhisperModelSpec {
  id: "tiny" | "base" | "small" | "medium" | "large-v3";
  displayName: string;
  approximateSizeMb: number;
  estimatedRamMb: number;
  estimatedVramMb: number;
  languages: string;
  installed: boolean;
  localPath: string | null;
  downloadState: "NOT_INSTALLED" | "DOWNLOADING" | "INSTALLED" | "ERROR";
}

export interface AudioEnvironmentStatus {
  checkedAt: string;
  ffmpegInstalled: boolean;
  ffmpegPath: string | null;
  ffprobeInstalled: boolean;
  ffprobePath: string | null;
  availableEngines: Array<{
    engine: WhisperEngineKind;
    installed: boolean;
    binaryPath: string | null;
    notes: string;
  }>;
  models: WhisperModelSpec[];
  readyForLocalTranscription: boolean;
  limitations: string[];
}

export interface AudioTranscriptSegment {
  index: number;
  startSeconds: number;
  endSeconds: number;
  timecode: string;
  text: string;
  confidence: number | null;
  incomplete: boolean;
}

export interface TimestampedChapter {
  timecode: string;
  startSeconds: number;
  title: string;
  summary: string;
}

export interface AudioContentAnalysis {
  executiveSummary: string;
  detailedSummary: string;
  mainTopics: string[];
  technicalConcepts: string[];
  technologies: string[];
  examples: string[];
  practicalApplications: string[];
  keyTerms: string[];
  comprehensionQuestions: string[];
  studySuggestions: string[];
  references: Array<{ label: string; url: string; timecode?: string }>;
  timestampedChapters: TimestampedChapter[];
  sourceFacts: string[];
  modelInterpretations: string[];
  analyzerModel: string;
}

export type MediaAssetStatus =
  | "QUEUED"
  | "EXTRACTING_AUDIO"
  | "TRANSCRIBING"
  | "ANALYZING"
  | "COMPLETED"
  | "PARTIAL"
  | "FAILED"
  | "CANCELLED";

export interface MediaProvenance {
  origin: "LOCAL_FILE" | "YOUTUBE_CAPTIONS" | "USER_TRANSCRIPT" | "AUTHORIZED_MEDIA";
  method: string;
  engine: string | null;
  model: string | null;
  incompleteSegments: number;
  notes: string[];
}

export interface MediaAssetRecord {
  id: string;
  projectId: string | null;
  title: string;
  sourceUrl: string | null;
  filePath: string | null;
  format: AudioMediaFormat | "transcript";
  sha256: string;
  durationSeconds: number | null;
  language: string | null;
  engine: string | null;
  model: string | null;
  accessMode: ContentAccessMode;
  status: MediaAssetStatus;
  segments: AudioTranscriptSegment[];
  transcriptText: string;
  analysis: AudioContentAnalysis | null;
  knowledgeItemId: string | null;
  provenance: MediaProvenance;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// FRENTE C — SEMANTIC KNOWLEDGE & HYBRID SEARCH
// ============================================================================

export type EmbeddingStatus = "INDEXED" | "STALE" | "INCOMPATIBLE";

export interface EmbeddingVectorRecord {
  id: string;
  knowledgeItemId: string;
  projectId: string | null;
  contentHash: string;
  model: string;
  providerId: string;
  version: string;
  dimensions: number;
  vector: number[];
  norm: number;
  status: EmbeddingStatus;
  createdAt: string;
  updatedAt: string;
}

export interface HybridSearchWeights {
  ftsWeight: number;
  semanticWeight: number;
  recencyWeight: number;
  projectAffinityWeight: number;
  provenanceWeight: number;
}

export type HybridSearchMode = "HYBRID" | "FTS_ONLY" | "SEMANTIC_ONLY";

export interface HybridSearchHit {
  item: KnowledgeItemRecord;
  finalScore: number;
  ftsScore: number;
  semanticScore: number;
  recencyScore: number;
  projectAffinityScore: number;
  provenanceScore: number;
  snippet: string;
  matchedTerms: string[];
  matchReasons: string[];
  embeddingModel: string | null;
  modeUsed: HybridSearchMode;
}

export interface SemanticIndexStatus {
  totalKnowledgeItems: number;
  indexedCount: number;
  staleCount: number;
  incompatibleCount: number;
  unindexedCount: number;
  activeProviderId: string | null;
  activeModel: string | null;
  activeDimensions: number | null;
  providerAvailable: boolean;
  weights: HybridSearchWeights;
  lastIndexedAt: string | null;
}

// ============================================================================
// FRENTE D — COMPUTER USE & BROWSER / DESKTOP AUTOMATION
// ============================================================================

export type ComputerUseRiskLevel = "LOW" | "MODERATE" | "HIGH";

export type ComputerUseActionType =
  | "BROWSER_NAVIGATE"
  | "BROWSER_INSPECT"
  | "BROWSER_EXTRACT"
  | "BROWSER_CLICK"
  | "BROWSER_FILL"
  | "BROWSER_SCREENSHOT"
  | "DESKTOP_SCREENSHOT"
  | "DESKTOP_INSPECT"
  | "DESKTOP_ACTION";

export interface DomainPolicyConfig {
  allowedDomains: string[];
  blockedDomains: string[];
  allowDownloads: boolean;
  maxRedirects: number;
  maxSessionMinutes: number;
  maxStepsPerSession: number;
  requireApprovalForUnknownDomains: boolean;
  updatedAt: string;
}

export type BrowserSessionStatus = "ACTIVE" | "PAUSED" | "STOPPED" | "EXPIRED" | "FAILED";

export interface BrowserSessionRecord {
  id: string;
  projectId: string | null;
  workId: string | null;
  status: BrowserSessionStatus;
  currentUrl: string | null;
  title: string | null;
  allowedDomains: string[];
  stepsExecuted: number;
  startedAt: string;
  expiresAt: string;
  stoppedAt: string | null;
  error: string | null;
}

export interface ActionVerificationCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface ActionVerificationResult {
  passed: boolean;
  checks: ActionVerificationCheck[];
  observedUrl?: string | null;
  observedTitle?: string | null;
}

export interface PromptInjectionReport {
  detected: boolean;
  severity: "NONE" | "LOW" | "MEDIUM" | "HIGH";
  patterns: string[];
  excerpt: string | null;
}

export interface ComputerUseActionRecord {
  id: string;
  sessionId: string | null;
  projectId: string | null;
  workId: string | null;
  actionType: ComputerUseActionType;
  target: string;
  riskLevel: ComputerUseRiskLevel;
  approvalId: string | null;
  approvalStatus: "AUTO" | "PENDING_APPROVAL" | "APPROVED" | "DENIED";
  status: "COMPLETED" | "BLOCKED" | "PENDING_APPROVAL" | "FAILED" | "CANCELLED";
  verification: ActionVerificationResult | null;
  promptInjection: PromptInjectionReport;
  screenshotPath: string | null;
  result: Record<string, unknown>;
  error: string | null;
  createdAt: string;
}

// ============================================================================
// FRENTE E — WINDOWS SYSTEM INTEGRATION
// ============================================================================

export type WindowsStartupMode = "DAEMON_ONLY" | "DAEMON_AND_UI";

export interface WindowsStartupConfig {
  taskName: string;
  enabled: boolean;
  mode: WindowsStartupMode;
  nodePath: string;
  cliPath: string;
  workspacePath: string;
  lastBootAt: string | null;
  lastError: string | null;
  installedAt: string | null;
  updatedAt: string;
}

export interface WindowsStartupStatus {
  platform: string;
  supported: boolean;
  schtasksAvailable: boolean;
  installed: boolean;
  enabled: boolean;
  mode: WindowsStartupMode;
  taskName: string;
  lastRunTime: string | null;
  lastResult: string | null;
  nextRunTime: string | null;
  config: WindowsStartupConfig | null;
  errors: string[];
}

export interface BootRecoveryReport {
  recoveredAt: string;
  alreadyRunning: boolean;
  worksRecovered: number;
  worksAwaitingReconciliation: number;
  schedulesEvaluated: number;
  schedulesDispatched: number;
  schedulesAwaitingApproval: number;
  schedulesSkipped: number;
  warnings: string[];
}

// ============================================================================
// EXPANSÕES COMPLEMENTARES — GOAL MANAGER & AUTONOMOUS DIAGNOSTICS
// ============================================================================

export type LongTermGoalStatus = "ACTIVE" | "PAUSED" | "COMPLETED" | "ARCHIVED";

export interface LongTermGoalMilestone {
  id: string;
  title: string;
  completed: boolean;
  evidence: string | null;
}

export interface LongTermGoalRecord {
  id: string;
  title: string;
  description: string;
  category: "CAREER" | "ENGINEERING" | "LEARNING" | "PROJECT" | "RESEARCH";
  status: LongTermGoalStatus;
  priority: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  projectIds: string[];
  learningGoalIds: string[];
  workIds: string[];
  targetDate: string | null;
  progressPercent: number;
  milestones: LongTermGoalMilestone[];
  createdAt: string;
  updatedAt: string;
}

export interface DiagnosticFinding {
  id: string;
  area:
    | "PROVIDERS"
    | "DAEMON"
    | "STORAGE"
    | "SCHEDULER"
    | "SEMANTIC_INDEX"
    | "AUDIOVISUAL"
    | "COMPUTER_USE"
    | "WINDOWS_STARTUP"
    | "RESOURCES";
  severity: "OK" | "INFO" | "WARNING" | "ERROR";
  title: string;
  detail: string;
  suggestedAction: string | null;
  requiresApproval: boolean;
}

export interface SystemDiagnosticReport {
  checkedAt: string;
  overallStatus: "HEALTHY" | "DEGRADED" | "ATTENTION_REQUIRED";
  findings: DiagnosticFinding[];
  summary: {
    healthyCount: number;
    warningCount: number;
    errorCount: number;
  };
}
