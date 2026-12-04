import { z } from "zod";
import type {
  McpPromptDescriptor,
  McpResourceDescriptor,
  McpToolDescriptor,
} from "../../kernel/stage6-types.js";

export const McpStatusInputSchema = z.object({}).strict();

export const McpProjectListInputSchema = z
  .object({
    status: z.enum(["ACTIVE", "ARCHIVED"]).optional(),
  })
  .strict();

export const McpProjectInspectInputSchema = z
  .object({
    projectId: z.string().min(1).max(128),
  })
  .strict();

export const McpFileListInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    path: z.string().max(512).default("."),
    recursive: z.boolean().default(false),
    maxEntries: z.number().int().min(1).max(200).default(100),
  })
  .strict();

export const McpFileReadInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    path: z.string().min(1).max(512),
    startLine: z.number().int().min(1).max(100_000).optional(),
    endLine: z.number().int().min(1).max(100_000).optional(),
    maxBytes: z.number().int().min(256).max(131_072).default(65_536),
  })
  .strict();

export const McpFileSearchInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    query: z.string().min(1).max(256),
    path: z.string().max(512).default("."),
    maxMatches: z.number().int().min(1).max(100).default(40),
  })
  .strict();

export const McpGitStatusInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const McpGitDiffInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    staged: z.boolean().default(false),
    targetPath: z.string().max(512).optional(),
  })
  .strict();

export const McpGitLogInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    limit: z.number().int().min(1).max(50).default(10),
  })
  .strict();

export const McpWorkListInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    kind: z.enum(["works", "workorders", "all"]).default("all"),
    status: z.string().max(64).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  })
  .strict();

export const McpWorkInspectInputSchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: z.enum(["work", "workorder"]).default("workorder"),
  })
  .strict();

export const McpAuditQueryInputSchema = z
  .object({
    actor: z.string().max(128).optional(),
    operation: z.string().max(128).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  })
  .strict();

export const McpDiagnosticsRunInputSchema = z
  .object({
    includeArchitectureAudit: z.boolean().default(false),
  })
  .strict();

export const McpWorkOrderCreateInputSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    correlationId: z.string().max(128).optional(),
    parentOrderId: z.string().max(128).optional(),
    idempotencyKey: z.string().max(128).optional(),
    assignedTo: z.string().max(128).optional(),
    objective: z.string().min(3).max(2_000),
    scope: z.array(z.string().max(256)).max(30).default([]),
    constraints: z.array(z.string().max(500)).max(30).default([]),
    acceptanceCriteria: z.array(z.string().min(1).max(500)).min(1).max(30),
    contextSummary: z.string().max(4_000).default(""),
    dependencies: z.array(z.string().max(256)).max(30).default([]),
    riskLevel: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("MEDIUM"),
  })
  .strict();

export const McpWorkOrderUpdateInputSchema = z
  .object({
    orderId: z.string().min(1).max(128),
    action: z.enum(["transition", "record_receipt", "close"]),
    toStatus: z
      .enum([
        "OPEN",
        "ASSIGNED",
        "IN_PROGRESS",
        "IN_REVIEW",
        "CHANGES_REQUESTED",
        "APPROVED",
        "ESCALATED_TO_HUMAN",
        "CANCELLED",
      ])
      .optional(),
    assignedTo: z.string().max(128).optional(),
    reason: z.string().max(1_000).optional(),
    contextSummary: z.string().max(4_000).optional(),
    receipt: z
      .object({
        branch: z.string().max(200).optional(),
        startCommit: z.string().max(64).optional(),
        endCommit: z.string().max(64).optional(),
        changedFiles: z.array(z.string().max(512)).max(200).default([]),
        commandsExecuted: z.array(z.string().max(500)).max(100).default([]),
        testsExecuted: z.array(z.string().max(500)).max(100).default([]),
        resultsSummary: z.string().min(1).max(4_000),
        errors: z.array(z.string().max(1_000)).max(50).default([]),
        durationMs: z.number().int().min(0).max(3_600_000).default(0),
        logRefs: z.array(z.string().max(512)).max(50).default([]),
        evidenceRefs: z.array(z.string().max(512)).max(50).default([]),
        checksPassed: z.boolean(),
        submitForReview: z.boolean().default(false),
      })
      .optional(),
    closureSummary: z.string().max(2_000).optional(),
  })
  .strict();

export const McpWorkOrderReviewInputSchema = z
  .object({
    orderId: z.string().min(1).max(128),
    receiptId: z.string().max(128).optional(),
    outcome: z.enum(["APPROVED", "CHANGES_REQUESTED", "REJECTED"]),
    evaluatedCriteria: z.array(z.string().max(500)).min(1).max(30),
    findings: z.array(z.string().max(1_000)).max(50).default([]),
    risks: z.array(z.string().max(1_000)).max(50).default([]),
    justification: z.string().min(3).max(2_000),
    requiresReexecution: z.boolean().optional(),
  })
  .strict();

export const McpVerifyRunInputSchema = z
  .object({
    check: z.enum(["typecheck", "lint", "test", "build"]),
    projectId: z.string().min(1).max(128).optional(),
    timeoutMs: z.number().int().min(10_000).max(300_000).default(180_000),
  })
  .strict();

export const MCP_TOOL_CATALOG: readonly McpToolDescriptor[] = [
  {
    name: "synapse.status",
    description: "Inspect SYNAPSE runtime status, active security posture, and governance summary.",
    requiredScope: "read:status",
    requiredCapability: "synapse.status",
    mutating: false,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "synapse.project.list",
    description: "List registered SYNAPSE projects.",
    requiredScope: "read:projects",
    requiredCapability: "synapse.project.list",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: ["ACTIVE", "ARCHIVED"] } },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.project.inspect",
    description: "Inspect metadata and work summary of a specific registered project.",
    requiredScope: "read:projects",
    requiredCapability: "synapse.project.inspect",
    mutating: false,
    inputSchema: {
      type: "object",
      required: ["projectId"],
      properties: { projectId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.file.list",
    description: "List workspace or project files within authorized WorkspaceGuard boundaries.",
    requiredScope: "read:files",
    requiredCapability: "synapse.file.list",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        path: { type: "string", default: "." },
        recursive: { type: "boolean", default: false },
        maxEntries: { type: "integer", minimum: 1, maximum: 200, default: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.file.read",
    description:
      "Read a non-sensitive workspace or project file with size limit, redaction, and prompt-injection tagging.",
    requiredScope: "read:files",
    requiredCapability: "synapse.file.read",
    mutating: false,
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        projectId: { type: "string" },
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
        maxBytes: { type: "integer", minimum: 256, maximum: 131072 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.file.search",
    description: "Search non-sensitive files inside the authorized workspace/project boundary.",
    requiredScope: "read:files",
    requiredCapability: "synapse.file.search",
    mutating: false,
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        projectId: { type: "string" },
        query: { type: "string" },
        path: { type: "string", default: "." },
        maxMatches: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.git.status",
    description: "Read-only Git branch, HEAD, and working tree status.",
    requiredScope: "read:git",
    requiredCapability: "synapse.git.status",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.git.diff",
    description: "Read-only redacted Git diff for workspace or project.",
    requiredScope: "read:git",
    requiredCapability: "synapse.git.diff",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        staged: { type: "boolean", default: false },
        targetPath: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.git.log",
    description: "Read-only recent Git commit history.",
    requiredScope: "read:git",
    requiredCapability: "synapse.git.log",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.work.list",
    description: "List works and/or multi-agent WorkOrders from the SYNAPSE ledger.",
    requiredScope: "read:work",
    requiredCapability: "synapse.work.list",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        kind: { type: "string", enum: ["works", "workorders", "all"], default: "all" },
        status: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.work.inspect",
    description:
      "Inspect a WorkItem or Multi-Agent WorkOrder including receipts, verdicts, and transitions.",
    requiredScope: "read:work",
    requiredCapability: "synapse.work.inspect",
    mutating: false,
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["work", "workorder"], default: "workorder" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.audit.query",
    description: "Read-only query of redacted SYNAPSE append-only audit events.",
    requiredScope: "read:audit",
    requiredCapability: "synapse.audit.query",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: {
        actor: { type: "string" },
        operation: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.diagnostics.run",
    description: "Run non-destructive SYNAPSE host, provider, storage, and security diagnostics.",
    requiredScope: "read:diagnostics",
    requiredCapability: "synapse.diagnostics.run",
    mutating: false,
    inputSchema: {
      type: "object",
      properties: { includeArchitectureAudit: { type: "boolean", default: false } },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.workorder.create",
    description: "Propose and persist a governed Multi-Agent WorkOrder in the Handoff Ledger.",
    requiredScope: "propose:workorder",
    requiredCapability: "synapse.workorder.create",
    mutating: true,
    inputSchema: {
      type: "object",
      required: ["objective", "acceptanceCriteria"],
      properties: {
        projectId: { type: "string" },
        correlationId: { type: "string" },
        parentOrderId: { type: "string" },
        idempotencyKey: { type: "string" },
        assignedTo: { type: "string" },
        objective: { type: "string" },
        scope: { type: "array", items: { type: "string" } },
        constraints: { type: "array", items: { type: "string" } },
        acceptanceCriteria: { type: "array", items: { type: "string" } },
        contextSummary: { type: "string" },
        dependencies: { type: "array", items: { type: "string" } },
        riskLevel: { type: "string", enum: ["LOW", "MEDIUM", "HIGH", "CRITICAL"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.workorder.update",
    description:
      "Transition a WorkOrder, record RunReceipt evidence, or execute verifiable closure.",
    requiredScope: "propose:workorder",
    requiredCapability: "synapse.workorder.update",
    mutating: true,
    inputSchema: {
      type: "object",
      required: ["orderId", "action"],
      properties: {
        orderId: { type: "string" },
        action: { type: "string", enum: ["transition", "record_receipt", "close"] },
        toStatus: { type: "string" },
        assignedTo: { type: "string" },
        reason: { type: "string" },
        contextSummary: { type: "string" },
        receipt: { type: "object" },
        closureSummary: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.workorder.review",
    description:
      "Record an independent ReviewVerdict for a WorkOrder (self-review and non-HUMAN HIGH/CRITICAL approvals denied).",
    requiredScope: "review:workorder",
    requiredCapability: "synapse.workorder.review",
    mutating: true,
    inputSchema: {
      type: "object",
      required: ["orderId", "outcome", "evaluatedCriteria", "justification"],
      properties: {
        orderId: { type: "string" },
        receiptId: { type: "string" },
        outcome: { type: "string", enum: ["APPROVED", "CHANGES_REQUESTED", "REJECTED"] },
        evaluatedCriteria: { type: "array", items: { type: "string" } },
        findings: { type: "array", items: { type: "string" } },
        risks: { type: "array", items: { type: "string" } },
        justification: { type: "string" },
        requiresReexecution: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "synapse.verify.run",
    description:
      "Run an allowlisted verification script (typecheck, lint, test, build) via NodeProcessRunner without shell.",
    requiredScope: "run:verify",
    requiredCapability: "synapse.verify.run",
    mutating: false,
    inputSchema: {
      type: "object",
      required: ["check"],
      properties: {
        check: { type: "string", enum: ["typecheck", "lint", "test", "build"] },
        projectId: { type: "string" },
        timeoutMs: { type: "integer", minimum: 10000, maximum: 300000, default: 180000 },
      },
      additionalProperties: false,
    },
  },
];

export const MCP_RESOURCES: readonly McpResourceDescriptor[] = [
  {
    uri: "synapse://continuity/agents",
    name: "AGENTS.md",
    description: "Root agent instructions, source-of-truth hierarchy, and session protocols.",
    mimeType: "text/markdown",
  },
  {
    uri: "synapse://continuity/project-state",
    name: "PROJECT_STATE.md",
    description: "Verified project snapshot and environment state.",
    mimeType: "text/markdown",
  },
  {
    uri: "synapse://continuity/architecture-map",
    name: "ARCHITECTURE_MAP.md",
    description: "SYNAPSE layered architecture, module map, and migration summary.",
    mimeType: "text/markdown",
  },
  {
    uri: "synapse://continuity/security-invariants",
    name: "SECURITY_INVARIANTS.md",
    description: "Non-negotiable security controls and human-only approval boundaries.",
    mimeType: "text/markdown",
  },
  {
    uri: "synapse://continuity/session-handoff",
    name: "SESSION_HANDOFF.md",
    description: "Latest session handoff notes and pending tasks.",
    mimeType: "text/markdown",
  },
  {
    uri: "synapse://status/summary",
    name: "Runtime Status Summary",
    description: "Redacted JSON snapshot of SYNAPSE runtime status.",
    mimeType: "application/json",
  },
];

export const MCP_PROMPTS: readonly McpPromptDescriptor[] = [
  {
    name: "synapse-session-start",
    description: "Standardized SYNAPSE session start briefing and verification checklist.",
    arguments: [
      {
        name: "projectId",
        description: "Optional project identifier to scope the briefing.",
        required: false,
      },
    ],
  },
  {
    name: "synapse-session-end",
    description: "Standardized SYNAPSE session handoff and continuity update checklist.",
    arguments: [
      {
        name: "orderId",
        description: "Optional WorkOrder identifier completed or paused during the session.",
        required: false,
      },
    ],
  },
  {
    name: "synapse-workorder-review",
    description:
      "Structured prompt for reviewing a WorkOrder RunReceipt against acceptance criteria.",
    arguments: [
      {
        name: "orderId",
        description: "WorkOrder identifier to inspect and review.",
        required: true,
      },
    ],
  },
];
