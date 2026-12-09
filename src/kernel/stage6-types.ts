// --- Stage 6: Agent Identity, Human-Only Approval, Handoff Ledger, MCP, Handoff Package & Obsidian Bridge ---

export type ActorKind =
  | "HUMAN"
  | "IMPLEMENTER_AGENT"
  | "REVIEWER_AGENT"
  | "SYSTEM_DAEMON"
  | "EXTERNAL_SERVICE";

export type ActorScope =
  | "read:status"
  | "read:projects"
  | "read:files"
  | "read:git"
  | "read:work"
  | "read:audit"
  | "read:diagnostics"
  | "propose:workorder"
  | "review:workorder"
  | "run:verify"
  | "handoff:export"
  | "handoff:import"
  | "obsidian:export"
  | "obsidian:import"
  | "approve:high_risk"
  | "admin:actors";

export type ActorCapability =
  | "synapse.status"
  | "synapse.project.list"
  | "synapse.project.inspect"
  | "synapse.file.list"
  | "synapse.file.read"
  | "synapse.file.search"
  | "synapse.git.status"
  | "synapse.git.diff"
  | "synapse.git.log"
  | "synapse.work.list"
  | "synapse.work.inspect"
  | "synapse.audit.query"
  | "synapse.diagnostics.run"
  | "synapse.workorder.create"
  | "synapse.workorder.update"
  | "synapse.workorder.review"
  | "synapse.verify.run"
  | "approval.decide.high_risk"
  | "handoff.package.export"
  | "handoff.package.import"
  | "obsidian.bridge.export"
  | "obsidian.bridge.import";

export interface ActorPrincipal {
  actorId: string;
  actorKind: ActorKind;
  displayName: string;
  scopes: ActorScope[];
  capabilities: ActorCapability[];
  sessionId: string | null;
  issuedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  metadata: Record<string, unknown>;
}

export type GovernanceRiskLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface ApprovalGovernanceRecord {
  approvalId: string;
  riskLevel: GovernanceRiskLevel;
  requiresHumanOnly: boolean;
  requesterActorId: string;
  requesterActorKind: ActorKind | null;
  deciderActorKind: ActorKind | null;
  contentDigest: string;
  nonce: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedBy: string | null;
  revalidatedAt: string | null;
}

// --- Multi-Agent Handoff Ledger Contracts ---

export type WorkOrderStatus =
  | "OPEN"
  | "ASSIGNED"
  | "IN_PROGRESS"
  | "IN_REVIEW"
  | "CHANGES_REQUESTED"
  | "APPROVED"
  | "CLOSED"
  | "ESCALATED_TO_HUMAN"
  | "CANCELLED";

export interface WorkOrderRecord {
  orderId: string;
  projectId: string | null;
  correlationId: string;
  parentOrderId: string | null;
  idempotencyKey: string | null;
  createdBy: string;
  assignedTo: string | null;
  objective: string;
  scope: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  contextSummary: string;
  dependencies: string[];
  riskLevel: GovernanceRiskLevel;
  requestedCapabilities: ActorCapability[];
  status: WorkOrderStatus;
  reviewCycleCount: number;
  maxReviewCycles: number;
  closureSummary: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface RunReceiptRecord {
  receiptId: string;
  orderId: string;
  correlationId: string;
  actorId: string;
  branch: string | null;
  startCommit: string | null;
  endCommit: string | null;
  changedFiles: string[];
  commandsExecuted: string[];
  testsExecuted: string[];
  resultsSummary: string;
  errors: string[];
  durationMs: number;
  logRefs: string[];
  evidenceRefs: string[];
  checksPassed: boolean;
  createdAt: string;
}

export type ReviewVerdictOutcome = "APPROVED" | "CHANGES_REQUESTED" | "REJECTED";

export interface ReviewVerdictRecord {
  verdictId: string;
  orderId: string;
  receiptId: string | null;
  correlationId: string;
  reviewerId: string;
  reviewerKind: ActorKind;
  outcome: ReviewVerdictOutcome;
  evaluatedCriteria: string[];
  findings: string[];
  risks: string[];
  justification: string;
  requiresReexecution: boolean;
  createdAt: string;
}

export interface HandoffTransitionRecord {
  transitionId: string;
  orderId: string;
  correlationId: string;
  fromStatus: WorkOrderStatus | null;
  toStatus: WorkOrderStatus;
  actorId: string;
  actorKind: ActorKind | null;
  reason: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface WorkOrderDetails {
  order: WorkOrderRecord;
  receipts: RunReceiptRecord[];
  verdicts: ReviewVerdictRecord[];
  transitions: HandoffTransitionRecord[];
  childOrders: WorkOrderRecord[];
}

// --- Stage 6.4: Unified WorkOrder <-> WorkItem Operational Lifecycle ---

export type WorkOrderWorkItemLinkRole = "PRIMARY" | "SUBTASK" | "VERIFICATION";

export interface WorkOrderWorkItemLink {
  orderId: string;
  workId: string;
  linkRole: WorkOrderWorkItemLinkRole;
  linkedBy: string;
  linkedAt: string;
}

export interface WorkOrderProgressSummary {
  totalWorkItems: number;
  completedWorkItems: number;
  activeWorkItems: number;
  blockedWorkItems: number;
  failedWorkItems: number;
  cancelledWorkItems: number;
  totalTasks: number;
  completedTasks: number;
  waitingApprovalTasks: number;
  failedTasks: number;
  /** Real percentage derived strictly from persisted tasks/work items, or null when no work items/tasks exist yet. */
  percentComplete: number | null;
}

export type OperationalLifecycleEventType =
  | "WORKORDER_CREATED"
  | "PLANNING_COMPLETED"
  | "WORKITEMS_CREATED"
  | "EXECUTION_STARTED"
  | "PROGRESS_UPDATED"
  | "APPROVAL_REQUESTED"
  | "APPROVAL_GRANTED"
  | "APPROVAL_DENIED"
  | "EXECUTION_INTERRUPTED"
  | "EXECUTION_FAILED"
  | "RECOVERY_STARTED"
  | "VERIFICATION_COMPLETED"
  | "REVIEW_COMPLETED"
  | "WORKORDER_CLOSED"
  | "WORKORDER_CANCELLED";

export interface OperationalLifecycleEvent {
  eventId: string;
  timestamp: string;
  correlationId: string | null;
  workOrderId: string | null;
  workItemId: string | null;
  taskId: string | null;
  projectId: string | null;
  actorId: string;
  eventType: OperationalLifecycleEventType;
  summary: string;
  payload: Record<string, unknown>;
}

// --- Portable ChatGPT Handoff Package Contracts ---

export const HANDOFF_PACKAGE_SCHEMA_VERSION_V1 = "1.0.0";
export const HANDOFF_PACKAGE_SCHEMA_VERSION_V2 = "2.0.0";
export const HANDOFF_PACKAGE_SCHEMA_VERSION = HANDOFF_PACKAGE_SCHEMA_VERSION_V1;

export type HandoffSigningKeyStatus = "ACTIVE" | "REVOKED";

export interface HandoffSigningKeyRecord {
  keyId: string;
  algorithm: "Ed25519";
  publicKeyPem: string;
  publicKeyFingerprint: string;
  ownerActorId: string;
  createdAt: string;
  revokedAt: string | null;
  status: HandoffSigningKeyStatus;
  vaultCredentialKey: string | null;
}

export interface HandoffPackageSignature {
  algorithm: "Ed25519";
  keyId: string;
  signerActorId: string;
  publicKeyFingerprint: string;
  signedAt: string;
  canonicalPayloadSha256: string;
  signatureBase64: string;
}

export type HandoffTrustStatus = "VERIFIED_SIGNED" | "UNVERIFIED_LEGACY" | "REJECTED";

export interface HandoffPackageFileEntry {
  relativePath: string;
  sha256: string;
  sizeBytes: number;
}

export interface HandoffPackageManifest {
  packageId: string;
  schemaVersion: string;
  projectId: string | null;
  projectName: string | null;
  createdAt: string;
  authorActorId: string;
  authorActorKind: ActorKind;
  workOrderId: string | null;
  correlationId: string | null;
  git: {
    branch: string | null;
    headCommit: string | null;
    dirty: boolean;
  };
  untrustedSourceTag: string;
  files: HandoffPackageFileEntry[];
  manifestContentSha256: string;
  signature?: HandoffPackageSignature;
}

export interface HandoffPackageVerifyResult {
  valid: boolean;
  trustStatus: HandoffTrustStatus;
  signatureValid: boolean;
  signerActorId: string | null;
  keyId: string | null;
  publicKeyFingerprint: string | null;
  packageId: string | null;
  schemaVersion: string | null;
  errors: string[];
  warnings: string[];
  unexpectedFiles: string[];
  missingFiles: string[];
  hashMismatches: string[];
  injectionFindings: string[];
}

export interface HandoffPackageImportResult {
  imported: boolean;
  trustStatus: HandoffTrustStatus;
  signatureVerified: boolean;
  signerActorId: string | null;
  keyId: string | null;
  packageId: string;
  sourceOrigin: string;
  untrusted: true;
  workOrderId: string | null;
  redactionsApplied: number;
  injectionRiskLevel: "NONE" | "LOW" | "MEDIUM" | "HIGH";
  warnings: string[];
  manifest: HandoffPackageManifest;
}

// --- Obsidian Bridge Contracts ---

export interface ObsidianBridgeConfig {
  vaultPath: string;
  targetFolder?: string;
  importTag?: string;
  allowReverseImport?: boolean;
}

export interface ObsidianNoteRecord {
  relativePath: string;
  synapseId: string;
  action: "CREATED" | "UPDATED" | "UNCHANGED" | "CONFLICT_SKIPPED";
  contentSha256: string;
  reason?: string;
}

export interface ObsidianExportResult {
  vaultPath: string;
  targetRoot: string;
  exportedAt: string;
  sourceCommit: string | null;
  notes: ObsidianNoteRecord[];
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  conflictCount: number;
}

export interface ObsidianImportedNote {
  relativePath: string;
  title: string;
  accepted: boolean;
  knowledgeItemId: string | null;
  injectionRisk: "NONE" | "LOW" | "MEDIUM" | "HIGH";
  reason: string;
}

export interface ObsidianImportResult {
  vaultPath: string;
  scannedCount: number;
  matchedTagCount: number;
  acceptedCount: number;
  rejectedCount: number;
  items: ObsidianImportedNote[];
}

// --- MCP Server Contracts ---

export interface McpToolDescriptor {
  name: string;
  description: string;
  requiredScope: ActorScope;
  requiredCapability: ActorCapability;
  mutating: boolean;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpPromptDescriptor {
  name: string;
  description: string;
  arguments: Array<{
    name: string;
    description: string;
    required: boolean;
  }>;
}
