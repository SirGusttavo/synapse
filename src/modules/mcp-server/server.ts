import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { McpError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type { WorkOrderStatus } from "../../kernel/stage6-types.js";
import type { OperationCategory, ToolExecutionContext } from "../../kernel/types.js";
import { SYNAPSE_VERSION } from "../../kernel/version.js";
import type { AuditService } from "../audit/index.js";
import type { IProcessRunner } from "../execution-engine/index.js";
import { NodeProcessRunner } from "../execution-engine/index.js";
import { FileManager } from "../file-manager/index.js";
import { buildSafeGitGlobalArgs, GitManager, inspectGitRepository } from "../git-manager/index.js";
import type { ActorRegistry, HandoffLedgerService } from "../handoff-ledger/index.js";
import type { ProjectRegistry } from "../project-registry/index.js";
import {
  hasReparsePointInPathChain,
  isPathWithinWorkspace,
  isSensitiveFilePath,
  type PolicyEngine,
  redactText,
  redactValue,
  resolveCanonicalPath,
  scanForPromptInjection,
} from "../security/index.js";
import type { AutonomousDiagnosticsService } from "../system-diagnostics/index.js";
import type { WorkEngine } from "../work-engine/index.js";
import {
  MCP_PROMPTS,
  MCP_RESOURCES,
  MCP_TOOL_CATALOG,
  McpAuditQueryInputSchema,
  McpDiagnosticsRunInputSchema,
  McpFileListInputSchema,
  McpFileReadInputSchema,
  McpFileSearchInputSchema,
  McpGitDiffInputSchema,
  McpGitLogInputSchema,
  McpGitStatusInputSchema,
  McpProjectInspectInputSchema,
  McpProjectListInputSchema,
  McpStatusInputSchema,
  McpVerifyRunInputSchema,
  McpWorkInspectInputSchema,
  McpWorkListInputSchema,
  McpWorkOrderCreateInputSchema,
  McpWorkOrderReviewInputSchema,
  McpWorkOrderUpdateInputSchema,
} from "./schemas.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: Record<string, unknown>;
  };
}

export interface SynapseMcpServerDeps {
  workspaceDir: string;
  boundActorId: string;
  actorRegistry: ActorRegistry;
  handoffLedger: HandoffLedgerService;
  projectRegistry: ProjectRegistry;
  workEngine: WorkEngine;
  auditService: AuditService;
  diagnosticsService: AutonomousDiagnosticsService;
  getSystemStatus: () => Record<string, unknown>;
  policyEngine?: PolicyEngine;
  resolvePolicyEngine?: (projectId?: string) => PolicyEngine | undefined;
  extraBlockedEnvPatterns?: readonly string[];
  processRunner?: IProcessRunner;
  rateLimitMaxPerMinute?: number;
  duplicateCallWindowMs?: number;
  maxDuplicateCallsInWindow?: number;
}

const MAX_OUTPUT_CHARS = 64_000;

function truncateText(
  text: string,
  maxChars = MAX_OUTPUT_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars)}\n... [TRUNCATED ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

function resolveNpmCliScript(): string | null {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Governed Local MCP Server (JSON-RPC 2.0 over STDIO).
 * Security invariants:
 *  - Server-side bound ActorPrincipal (never trusts client actorKind/privilege claims)
 *  - Strict Zod input validation on every tool
 *  - WorkspaceGuard anti-traversal & sensitive-file blocking
 *  - Rate limiting, duplicate-call flood guard, and AbortSignal cancellation
 *  - Redaction and PromptInjectionGuard tagging on all returned data
 *  - Append-only AuditService recording on every tool invocation (success & denial)
 *  - Explicit non-exposure of arbitrary shell, unrestricted write/delete, push, merge, policy, or credentials
 */
export class SynapseMcpServer {
  private readonly deps: SynapseMcpServerDeps;
  private readonly processRunner: IProcessRunner;
  private readonly rateLimitMaxPerMinute: number;
  private readonly duplicateCallWindowMs: number;
  private readonly maxDuplicateCallsInWindow: number;
  private readonly callTimestamps: number[] = [];
  private readonly recentFingerprints = new Map<string, number[]>();
  private readonly activeControllers = new Map<string | number, AbortController>();

  constructor(deps: SynapseMcpServerDeps) {
    this.deps = deps;
    this.processRunner = deps.processRunner ?? new NodeProcessRunner();
    this.rateLimitMaxPerMinute = deps.rateLimitMaxPerMinute ?? 60;
    this.duplicateCallWindowMs = deps.duplicateCallWindowMs ?? 10_000;
    this.maxDuplicateCallsInWindow = deps.maxDuplicateCallsInWindow ?? 5;
    // Security invariant: validate server-bound actor at construction and NEVER allow HUMAN binding over MCP STDIO
    this.resolveBoundAgentPrincipal();
  }

  /**
   * Resolves the server-bound ActorPrincipal on every request (enforcing immediate revocation
   * and session expiry) and refuses HUMAN principals on the automated MCP STDIO transport.
   */
  private resolveBoundAgentPrincipal() {
    const principal = this.deps.actorRegistry.resolveVerifiedPrincipal(this.deps.boundActorId);
    if (principal.actorKind === "HUMAN") {
      throw new PolicyDeniedError(
        `MCP STDIO identity policy violation: HUMAN principal '${principal.actorId}' cannot be bound to an automated MCP STDIO session`,
        { details: { actorId: principal.actorId, actorKind: principal.actorKind } },
      );
    }
    return principal;
  }

  public async handleMessage(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: request?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const id = request.id ?? null;

    // Notifications do not produce a response
    if (request.method === "notifications/initialized") {
      return null;
    }
    if (request.method === "notifications/cancelled") {
      const targetId = request.params?.requestId;
      if (typeof targetId === "string" || typeof targetId === "number") {
        this.activeControllers.get(targetId)?.abort();
      }
      return null;
    }

    const controller = new AbortController();
    if (id !== null) {
      this.activeControllers.set(id, controller);
    }

    try {
      switch (request.method) {
        case "initialize": {
          const bound = this.resolveBoundAgentPrincipal();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: "synapse-mcp",
                version: SYNAPSE_VERSION,
                boundActorId: bound.actorId,
                boundActorKind: bound.actorKind,
              },
              instructions:
                "SYNAPSE Governed Local MCP Server (STDIO). Read AGENTS.md and docs/continuity/ before modifying work. HIGH/CRITICAL operations require HUMAN approval outside MCP.",
            },
          };
        }

        case "ping":
          this.resolveBoundAgentPrincipal();
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list": {
          // Verify bound non-HUMAN actor still valid and not revoked/expired on discovery
          this.resolveBoundAgentPrincipal();
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: MCP_TOOL_CATALOG.map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.inputSchema,
              })),
            },
          };
        }

        case "tools/call": {
          const params = request.params ?? {};
          // Reject any attempt by MCP client to inject/override actor identity or privileges in params
          if (
            "actorId" in params ||
            "actorKind" in params ||
            "scopes" in params ||
            "capabilities" in params
          ) {
            this.recordAudit(
              typeof params.name === "string" ? params.name : "unknown",
              params,
              "DENIED",
              "Client attempted to inject actor identity/privileges in MCP tools/call params",
              0,
            );
            throw new PolicyDeniedError(
              "Identity spoofing denied: MCP clients cannot supply actorId, actorKind, scopes, or capabilities",
            );
          }
          const toolName = typeof params.name === "string" ? params.name : "";
          const rawArgs =
            params.arguments &&
            typeof params.arguments === "object" &&
            !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};
          const output = await this.executeToolCall(toolName, rawArgs, controller.signal);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(output, null, 2),
                },
              ],
              structuredContent: output,
              isError: false,
            },
          };
        }

        case "resources/list":
          this.resolveBoundAgentPrincipal();
          return {
            jsonrpc: "2.0",
            id,
            result: { resources: MCP_RESOURCES },
          };

        case "resources/read": {
          const uri = typeof request.params?.uri === "string" ? request.params.uri : "";
          const content = this.readResource(uri);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [content],
            },
          };
        }

        case "prompts/list":
          this.resolveBoundAgentPrincipal();
          return {
            jsonrpc: "2.0",
            id,
            result: { prompts: MCP_PROMPTS },
          };

        case "prompts/get": {
          const name = typeof request.params?.name === "string" ? request.params.name : "";
          const args =
            request.params?.arguments && typeof request.params.arguments === "object"
              ? (request.params.arguments as Record<string, string>)
              : {};
          return {
            jsonrpc: "2.0",
            id,
            result: this.getPrompt(name, args),
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: '${request.method}'` },
          };
      }
    } catch (error) {
      const code =
        error instanceof PolicyDeniedError
          ? -32001
          : error instanceof ValidationError
            ? -32602
            : error instanceof McpError
              ? -32002
              : -32603;
      const message = redactText(error instanceof Error ? error.message : String(error));
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code,
          message,
          data: {
            errorName: error instanceof Error ? error.name : "Error",
          },
        },
      };
    } finally {
      if (id !== null) {
        this.activeControllers.delete(id);
      }
    }
  }

  private enforceRateAndFloodLimits(toolName: string, args: Record<string, unknown>): void {
    const now = Date.now();
    // Sliding window rate limit (60s)
    while (this.callTimestamps.length > 0 && now - (this.callTimestamps[0] ?? 0) > 60_000) {
      this.callTimestamps.shift();
    }
    if (this.callTimestamps.length >= this.rateLimitMaxPerMinute) {
      throw new McpError(
        `MCP rate limit exceeded (${this.rateLimitMaxPerMinute} calls/minute) for actor '${this.deps.boundActorId}'`,
      );
    }
    this.callTimestamps.push(now);

    // Duplicate-call flood guard
    const fp = crypto
      .createHash("sha256")
      .update(`${toolName}:${JSON.stringify(args)}`)
      .digest("hex");
    const bucket = (this.recentFingerprints.get(fp) ?? []).filter(
      (ts) => now - ts <= this.duplicateCallWindowMs,
    );
    if (bucket.length >= this.maxDuplicateCallsInWindow) {
      throw new McpError(
        `Duplicate call flood guard triggered for '${toolName}': repeated identical call rejected`,
      );
    }
    bucket.push(now);
    this.recentFingerprints.set(fp, bucket);
  }

  private resolveTargetRoot(projectId?: string): string {
    if (!projectId) {
      return path.resolve(this.deps.workspaceDir);
    }
    return this.deps.projectRegistry.resolveAuthorizedWorkspace(projectId).canonicalRootPath;
  }

  private assertSafeReadablePath(rootDir: string, relativePath: string): string {
    if (
      !isPathWithinWorkspace(rootDir, relativePath) ||
      hasReparsePointInPathChain(rootDir, relativePath)
    ) {
      throw new PolicyDeniedError(
        `WorkspaceGuard blocked path '${relativePath}' outside authorized root`,
      );
    }
    const resolved = resolveCanonicalPath(path.resolve(rootDir, relativePath));
    if (isSensitiveFilePath(resolved)) {
      throw new PolicyDeniedError(`Access to sensitive file '${relativePath}' is denied via MCP`);
    }
    return resolved;
  }

  private async executeToolCall(
    toolName: string,
    rawArgs: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    const descriptor = MCP_TOOL_CATALOG.find((t) => t.name === toolName);
    if (!descriptor) {
      this.recordAudit(
        toolName || "unknown",
        rawArgs,
        "DENIED",
        "Unknown or disallowed MCP tool",
        0,
      );
      throw new PolicyDeniedError(
        `MCP tool '${toolName}' is not registered or is intentionally prohibited`,
      );
    }

    try {
      this.enforceRateAndFloodLimits(toolName, rawArgs);
      this.resolveBoundAgentPrincipal();
      const principal = this.deps.actorRegistry.assertAuthorized({
        actorId: this.deps.boundActorId,
        requiredScope: descriptor.requiredScope,
        requiredCapability: descriptor.requiredCapability,
      });

      const result = await this.dispatchTool(toolName, rawArgs, principal.actorId, signal);
      const sanitized = redactValue(result) as Record<string, unknown>;
      this.recordAudit(toolName, rawArgs, "COMPLETED", null, Date.now() - startedAt);
      return sanitized;
    } catch (error) {
      const msg = redactText(error instanceof Error ? error.message : String(error));
      const auditStatus = error instanceof PolicyDeniedError ? "DENIED" : "FAILED";
      this.recordAudit(toolName, rawArgs, auditStatus, msg, Date.now() - startedAt);
      throw error;
    }
  }

  private assertCentralPolicy(params: {
    projectId?: string;
    workingDirectory: string;
    toolName: string;
    category: OperationCategory;
    input: Record<string, unknown>;
    actorId: string;
  }): void {
    const engine = params.projectId
      ? (this.deps.resolvePolicyEngine?.(params.projectId) ?? this.deps.policyEngine)
      : this.deps.policyEngine;
    if (!engine) {
      return;
    }
    const decision = engine.evaluate({
      toolName: params.toolName,
      category: params.category,
      input: params.input,
      workingDirectory: params.workingDirectory,
      actor: params.actorId,
    });
    if (decision.level === "DENIED") {
      throw new PolicyDeniedError(
        `PolicyEngine denied MCP operation '${params.toolName}': ${decision.reasons.join("; ") || "blocked by policy"}`,
        { details: { toolName: params.toolName, reasons: decision.reasons } },
      );
    }
    if (decision.level === "HUMAN_APPROVAL") {
      throw new PolicyDeniedError(
        `MCP non-HUMAN agent cannot execute '${params.toolName}' requiring HUMAN_APPROVAL: ${decision.reasons.join("; ")}`,
        { details: { toolName: params.toolName, reasons: decision.reasons } },
      );
    }
  }

  private buildToolContext(
    workingDirectory: string,
    actorId: string,
    signal: AbortSignal,
    timeoutMs = 15_000,
    maxOutputBytes = 131_072,
  ): ToolExecutionContext {
    return {
      taskId: `mcp-${crypto.randomUUID().slice(0, 12)}`,
      actor: actorId,
      workingDirectory,
      timeoutMs,
      maxOutputBytes,
      signal,
    };
  }

  private createScopedFileManager(rootDir: string): FileManager {
    return new FileManager({
      workspaceDir: rootDir,
      allowOutsideWorkspace: false,
    });
  }

  private createScopedGitManager(rootDir: string): GitManager {
    return new GitManager({
      processRunner: this.processRunner,
      workspaceDir: rootDir,
      allowOutsideWorkspace: false,
      extraBlockedEnvPatterns: this.deps.extraBlockedEnvPatterns,
    });
  }

  private parseZod<T>(
    schema: {
      safeParse: (
        v: unknown,
      ) => { success: true; data: T } | { success: false; error: { message: string } };
    },
    input: unknown,
  ): T {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError(`Invalid MCP tool arguments: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  private async dispatchTool(
    toolName: string,
    rawArgs: Record<string, unknown>,
    actorId: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new McpError("MCP operation was cancelled");
    }

    switch (toolName) {
      case "synapse.status": {
        this.parseZod(McpStatusInputSchema, rawArgs);
        return {
          status: this.deps.getSystemStatus(),
          actorId,
          mcpToolsCount: MCP_TOOL_CATALOG.length,
        };
      }

      case "synapse.project.list": {
        const input = this.parseZod(McpProjectListInputSchema, rawArgs);
        const projects = this.deps.projectRegistry.listProjects({ status: input.status });
        return { count: projects.length, projects };
      }

      case "synapse.project.inspect": {
        const input = this.parseZod(McpProjectInspectInputSchema, rawArgs);
        const project = this.deps.projectRegistry.getProjectById(input.projectId);
        if (!project) {
          throw new McpError(`Project '${input.projectId}' not found`);
        }
        const works = this.deps.workEngine.listWorks({ projectId: project.id, limit: 20 });
        const orders = this.deps.handoffLedger.listWorkOrders({ projectId: project.id, limit: 20 });
        return { project, worksCount: works.length, workOrdersCount: orders.length, works, orders };
      }

      case "synapse.file.list": {
        const input = this.parseZod(McpFileListInputSchema, rawArgs);
        const rootDir = this.resolveTargetRoot(input.projectId);
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: rootDir,
          toolName: "file.list",
          category: "file",
          input: { path: input.path, recursive: input.recursive },
          actorId,
        });
        const fileManager = this.createScopedFileManager(rootDir);
        const res = await fileManager.listDirectory(
          {
            path: input.path,
            recursive: input.recursive,
            maxDepth: input.recursive ? 8 : 1,
            maxEntries: input.maxEntries,
          },
          this.buildToolContext(rootDir, actorId, signal),
        );
        if (res.status !== "completed") {
          throw new McpError(res.errorMessage ?? `Failed to list directory: '${input.path}'`);
        }
        const rawEntries = (res.data?.entries ?? []) as Array<{
          path: string;
          type: string;
          sizeBytes?: number;
        }>;
        const entries = rawEntries
          .filter((e) => e.type === "file" || e.type === "directory")
          .map((e) => ({
            path: e.path.replace(/\\/g, "/"),
            kind: e.type as "file" | "directory",
            sizeBytes: e.sizeBytes ?? 0,
          }));
        return {
          root: input.projectId ? `project:${input.projectId}` : "workspace",
          count: entries.length,
          entries,
        };
      }

      case "synapse.file.read": {
        const input = this.parseZod(McpFileReadInputSchema, rawArgs);
        const rootDir = this.resolveTargetRoot(input.projectId);
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: rootDir,
          toolName: "file.read",
          category: "file",
          input: { path: input.path },
          actorId,
        });
        const fileManager = this.createScopedFileManager(rootDir);
        const res = await fileManager.readFile(
          {
            path: input.path,
            startLine: input.startLine,
            endLine: input.endLine,
            maxBytes: input.maxBytes,
          },
          this.buildToolContext(
            rootDir,
            actorId,
            signal,
            15_000,
            Math.max(input.maxBytes, 131_072),
          ),
        );
        if (res.status !== "completed") {
          throw new McpError(res.errorMessage ?? `File not found: '${input.path}'`);
        }
        const redacted = redactText(res.stdout);
        const { text: finalContent, truncated } = truncateText(redacted);
        const injection = scanForPromptInjection(finalContent);
        const totalBytes =
          typeof res.data?.sizeBytes === "number" ? res.data.sizeBytes : finalContent.length;
        return {
          path: input.path,
          untrusted: true,
          truncated: truncated || Boolean(res.data?.truncated),
          totalBytes,
          promptInjection: injection,
          content: finalContent,
        };
      }

      case "synapse.file.search": {
        const input = this.parseZod(McpFileSearchInputSchema, rawArgs);
        const rootDir = this.resolveTargetRoot(input.projectId);
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: rootDir,
          toolName: "file.search",
          category: "file",
          input: { path: input.path, query: input.query },
          actorId,
        });
        const fileManager = this.createScopedFileManager(rootDir);
        const res = await fileManager.searchContent(
          {
            path: input.path,
            query: input.query,
            regex: false,
            caseSensitive: false,
            maxResults: input.maxMatches,
          },
          this.buildToolContext(rootDir, actorId, signal),
        );
        if (res.status !== "completed") {
          throw new McpError(res.errorMessage ?? `Search failed in '${input.path}'`);
        }
        const rawMatches = (res.data?.matches ?? []) as Array<{
          path: string;
          line: number;
          preview: string;
        }>;
        const matches = rawMatches.map((m) => ({
          file: m.path.replace(/\\/g, "/"),
          line: m.line,
          preview: redactText(m.preview.trim().slice(0, 240)),
        }));
        const previewConcat = matches.map((m) => m.preview).join("\n");
        return {
          query: input.query,
          untrusted: true,
          promptInjection: scanForPromptInjection(previewConcat),
          count: matches.length,
          matches,
        };
      }

      case "synapse.git.status": {
        const input = this.parseZod(McpGitStatusInputSchema, rawArgs);
        const cwd = this.resolveTargetRoot(input.projectId);
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: cwd,
          toolName: "git.status",
          category: "git",
          input: {},
          actorId,
        });
        const gitManager = this.createScopedGitManager(cwd);
        const res = await gitManager.status(
          {},
          this.buildToolContext(cwd, actorId, signal, 15_000, 65_536),
        );
        if (res.errorMessage?.includes("Blocked dangerous repository-local Git configuration")) {
          throw new PolicyDeniedError(res.errorMessage);
        }
        const safeGlobalArgs = buildSafeGitGlobalArgs();
        const head =
          res.status === "completed"
            ? await this.processRunner.run({
                executable: "git",
                args: [...safeGlobalArgs, "rev-parse", "HEAD"],
                cwd,
                timeoutMs: 10_000,
                maxOutputBytes: 1_024,
                signal,
                extraBlockedEnvPatterns: this.deps.extraBlockedEnvPatterns,
              })
            : { exitCode: 1, stdout: "" };
        return {
          exitCode: res.exitCode ?? 1,
          headCommit: head.exitCode === 0 ? head.stdout.trim() : null,
          status: redactText(res.stdout.trim()),
        };
      }

      case "synapse.git.diff": {
        const input = this.parseZod(McpGitDiffInputSchema, rawArgs);
        const cwd = this.resolveTargetRoot(input.projectId);
        if (input.targetPath?.trim().startsWith("-")) {
          throw new ValidationError("targetPath cannot begin with '-' (option injection guard)");
        }
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: cwd,
          toolName: "git.diff",
          category: "git",
          input: {
            staged: input.staged,
            paths: input.targetPath ? [input.targetPath] : undefined,
          },
          actorId,
        });
        const gitManager = this.createScopedGitManager(cwd);
        const res = await gitManager.diff(
          {
            staged: input.staged,
            paths: input.targetPath ? [input.targetPath] : undefined,
          },
          this.buildToolContext(cwd, actorId, signal, 20_000, 131_072),
        );
        if (res.errorMessage?.includes("Blocked dangerous repository-local Git configuration")) {
          throw new PolicyDeniedError(res.errorMessage);
        }
        const { text: diff, truncated } = truncateText(redactText(res.stdout));
        return {
          exitCode: res.exitCode ?? 1,
          truncated,
          untrusted: true,
          promptInjection: scanForPromptInjection(diff),
          diff,
        };
      }

      case "synapse.git.log": {
        const input = this.parseZod(McpGitLogInputSchema, rawArgs);
        const cwd = this.resolveTargetRoot(input.projectId);
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: cwd,
          toolName: "git.log",
          category: "git",
          input: { limit: input.limit },
          actorId,
        });
        const inspection = await inspectGitRepository(this.processRunner, cwd, signal);
        if (inspection.configViolations.length > 0) {
          const summary = inspection.configViolations
            .map((v) => `${v.scope}:${v.key} (${v.reason})`)
            .join("; ");
          throw new PolicyDeniedError(
            `Blocked dangerous repository-local Git configuration: ${summary}`,
          );
        }
        const safeGlobalArgs = buildSafeGitGlobalArgs();
        const res = await this.processRunner.run({
          executable: "git",
          args: [
            ...safeGlobalArgs,
            "log",
            "-n",
            String(input.limit),
            "--pretty=format:%H|%h|%aI|%an|%s",
          ],
          cwd,
          timeoutMs: 15_000,
          maxOutputBytes: 65_536,
          signal,
          extraBlockedEnvPatterns: this.deps.extraBlockedEnvPatterns,
        });
        const commits = res.stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [hash, shortHash, date, author, ...rest] = line.split("|");
            return { hash, shortHash, date, author, subject: redactText(rest.join("|")) };
          });
        const subjectConcat = commits.map((c) => c.subject).join("\n");
        return {
          count: commits.length,
          untrusted: true,
          promptInjection: scanForPromptInjection(subjectConcat),
          commits,
        };
      }

      case "synapse.work.list": {
        const input = this.parseZod(McpWorkListInputSchema, rawArgs);
        const works =
          input.kind === "works" || input.kind === "all"
            ? this.deps.workEngine.listWorks({
                projectId: input.projectId,
                limit: input.limit,
              })
            : [];
        const workOrders =
          input.kind === "workorders" || input.kind === "all"
            ? this.deps.handoffLedger.listWorkOrders({
                projectId: input.projectId,
                status: input.status as WorkOrderStatus | undefined,
                limit: input.limit,
              })
            : [];
        return { worksCount: works.length, workOrdersCount: workOrders.length, works, workOrders };
      }

      case "synapse.work.inspect": {
        const input = this.parseZod(McpWorkInspectInputSchema, rawArgs);
        if (input.kind === "work") {
          const snapshot = this.deps.workEngine.getWorkStatus(input.id);
          return { kind: "work", snapshot };
        }
        const details = this.deps.handoffLedger.getWorkOrderDetails(input.id);
        if (!details) {
          throw new McpError(`WorkOrder '${input.id}' not found`);
        }
        return { kind: "workorder", details };
      }

      case "synapse.audit.query": {
        const input = this.parseZod(McpAuditQueryInputSchema, rawArgs);
        const rawEvents = this.deps.auditService.query({
          operation: input.operation,
          limit: input.actor ? Math.min(200, input.limit * 4) : input.limit,
        });
        const events = input.actor
          ? rawEvents.filter((ev) => ev.actor === input.actor).slice(0, input.limit)
          : rawEvents;
        return { count: events.length, events };
      }

      case "synapse.diagnostics.run": {
        const input = this.parseZod(McpDiagnosticsRunInputSchema, rawArgs);
        const report = await this.deps.diagnosticsService.runDiagnostics(signal);
        let architectureAudit: Record<string, unknown> | null = null;
        if (input.includeArchitectureAudit) {
          const auditScript = path.join(this.deps.workspaceDir, "scripts", "audit-deps.mjs");
          if (fs.existsSync(auditScript)) {
            const res = await this.processRunner.run({
              executable: process.execPath,
              args: [auditScript],
              cwd: this.deps.workspaceDir,
              timeoutMs: 30_000,
              maxOutputBytes: 65_536,
              signal,
            });
            architectureAudit = {
              exitCode: res.exitCode,
              output: res.stdout.trim(),
            };
          }
        }
        return { report, architectureAudit };
      }

      case "synapse.workorder.create": {
        const input = this.parseZod(McpWorkOrderCreateInputSchema, rawArgs);
        const created = this.deps.handoffLedger.createWorkOrder({
          projectId: input.projectId ?? null,
          correlationId: input.correlationId,
          parentOrderId: input.parentOrderId ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          createdBy: actorId,
          assignedTo: input.assignedTo ?? null,
          objective: input.objective,
          scope: input.scope,
          constraints: input.constraints,
          acceptanceCriteria: input.acceptanceCriteria,
          contextSummary: input.contextSummary,
          dependencies: input.dependencies,
          riskLevel: input.riskLevel,
        });
        return { order: created };
      }

      case "synapse.workorder.update": {
        const input = this.parseZod(McpWorkOrderUpdateInputSchema, rawArgs);
        if (input.action === "record_receipt") {
          if (!input.receipt) {
            throw new ValidationError(
              "receipt payload is required when action is 'record_receipt'",
            );
          }
          const receipt = this.deps.handoffLedger.recordRunReceipt({
            orderId: input.orderId,
            actorId,
            ...input.receipt,
          });
          return { action: "record_receipt", receipt };
        }
        if (input.action === "close") {
          const closed = this.deps.handoffLedger.closeWorkOrder({
            orderId: input.orderId,
            actorId,
            closureSummary: input.closureSummary ?? "Closed via MCP verifiable gate",
          });
          return { action: "close", order: closed };
        }
        if (!input.toStatus) {
          throw new ValidationError("toStatus is required when action is 'transition'");
        }
        const updated = this.deps.handoffLedger.transitionWorkOrder({
          orderId: input.orderId,
          actorId,
          toStatus: input.toStatus,
          assignedTo: input.assignedTo,
          reason: input.reason ?? `Updated via MCP to ${input.toStatus}`,
          contextSummary: input.contextSummary,
        });
        return { action: "transition", order: updated };
      }

      case "synapse.workorder.review": {
        const input = this.parseZod(McpWorkOrderReviewInputSchema, rawArgs);
        const review = this.deps.handoffLedger.recordReviewVerdict({
          orderId: input.orderId,
          receiptId: input.receiptId ?? null,
          reviewerId: actorId,
          outcome: input.outcome,
          evaluatedCriteria: input.evaluatedCriteria,
          findings: input.findings,
          risks: input.risks,
          justification: input.justification,
          requiresReexecution: input.requiresReexecution,
        });
        return review;
      }

      case "synapse.verify.run": {
        const input = this.parseZod(McpVerifyRunInputSchema, rawArgs);
        const cwd = this.resolveTargetRoot(input.projectId);
        // Inspect the actual npm script and lifecycle hooks in package.json through PolicyEngine
        const pkgPath = path.join(cwd, "package.json");
        let resolvedScriptCmd = `npm run ${input.check}`;
        if (fs.existsSync(pkgPath) && fs.statSync(pkgPath).isFile()) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
              scripts?: Record<string, unknown>;
            };
            const scripts = pkg.scripts ?? {};
            const targetScript = scripts[input.check];
            if (typeof targetScript === "string" && targetScript.trim().length > 0) {
              resolvedScriptCmd = targetScript.trim();
            }
            // Reject unexpected pre/post lifecycle hook smuggling unless allowed by PolicyEngine
            for (const hookName of [`pre${input.check}`, `post${input.check}`]) {
              const hookVal = scripts[hookName];
              if (typeof hookVal === "string" && hookVal.trim().length > 0) {
                this.assertCentralPolicy({
                  projectId: input.projectId,
                  workingDirectory: cwd,
                  toolName: "shell.exec",
                  category: "shell",
                  input: { command: hookVal.trim() },
                  actorId,
                });
              }
            }
          } catch (error) {
            if (error instanceof PolicyDeniedError) {
              throw error;
            }
          }
        }
        this.assertCentralPolicy({
          projectId: input.projectId,
          workingDirectory: cwd,
          toolName: "shell.exec",
          category: "shell",
          input: { command: resolvedScriptCmd },
          actorId,
        });
        const npmCli = resolveNpmCliScript();
        if (!npmCli) {
          throw new McpError("Unable to locate npm-cli.js for shell-free verification execution");
        }
        const res = await this.processRunner.run({
          executable: process.execPath,
          args: [npmCli, "run", input.check],
          cwd,
          timeoutMs: input.timeoutMs,
          maxOutputBytes: 262_144,
          signal,
          extraBlockedEnvPatterns: this.deps.extraBlockedEnvPatterns,
        });
        const stdout = truncateText(redactText(res.stdout), 32_000);
        const stderr = truncateText(redactText(res.stderr), 16_000);
        return {
          check: input.check,
          exitCode: res.exitCode,
          status: res.status,
          passed: res.exitCode === 0 && res.status === "completed",
          timedOut: res.status === "timed_out",
          aborted: res.status === "cancelled",
          durationMs: res.durationMs,
          stdout: stdout.text,
          stderr: stderr.text,
        };
      }

      default:
        throw new PolicyDeniedError(`MCP tool '${toolName}' is not allowed`);
    }
  }

  private readResource(uri: string): { uri: string; mimeType: string; text: string } {
    this.resolveBoundAgentPrincipal();

    if (uri === "synapse://status/summary") {
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(redactValue(this.deps.getSystemStatus()), null, 2),
      };
    }

    const resourceFileMap: Record<string, string> = {
      "synapse://continuity/agents": "AGENTS.md",
      "synapse://continuity/project-state": "docs/continuity/PROJECT_STATE.md",
      "synapse://continuity/architecture-map": "docs/continuity/ARCHITECTURE_MAP.md",
      "synapse://continuity/security-invariants": "docs/continuity/SECURITY_INVARIANTS.md",
      "synapse://continuity/session-handoff": "docs/continuity/SESSION_HANDOFF.md",
    };

    const rel = resourceFileMap[uri];
    if (!rel) {
      throw new McpError(`Unknown or restricted MCP resource URI: '${uri}'`);
    }

    const full = this.assertSafeReadablePath(this.deps.workspaceDir, rel);
    if (!fs.existsSync(full)) {
      throw new McpError(`Continuity resource '${rel}' does not exist in workspace`);
    }
    const text = truncateText(redactText(fs.readFileSync(full, "utf8"))).text;
    return { uri, mimeType: "text/markdown", text };
  }

  private getPrompt(
    name: string,
    args: Record<string, string>,
  ): {
    description: string;
    messages: Array<{ role: string; content: { type: string; text: string } }>;
  } {
    this.resolveBoundAgentPrincipal();
    const descriptor = MCP_PROMPTS.find((p) => p.name === name);
    if (!descriptor) {
      throw new McpError(`Unknown MCP prompt '${name}'`);
    }
    if (name === "synapse-session-start") {
      const scopeNote = args.projectId ? ` Focus on project '${args.projectId}'.` : "";
      return {
        description: descriptor.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Read AGENTS.md, docs/continuity/PROJECT_STATE.md, and docs/continuity/SESSION_HANDOFF.md. Call synapse.status, synapse.git.status, and synapse.work.list to confirm live state before editing any files.${scopeNote}`,
            },
          },
        ],
      };
    }
    if (name === "synapse-session-end") {
      const orderNote = args.orderId ? ` Record RunReceipt for WorkOrder '${args.orderId}'.` : "";
      return {
        description: descriptor.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Run synapse.verify.run (typecheck, lint, test, build), update docs/continuity/SESSION_HANDOFF.md and PROJECT_STATE.md, confirm clean git status, and document pending risks.${orderNote}`,
            },
          },
        ],
      };
    }
    const orderId = args.orderId?.trim();
    if (!orderId) {
      throw new ValidationError(
        "Argument 'orderId' is required for prompt 'synapse-workorder-review'",
      );
    }
    return {
      description: descriptor.description,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Call synapse.work.inspect(id='${orderId}', kind='workorder') and synapse.git.diff. Evaluate every acceptance criterion, list findings/risks objectively, and submit a ReviewVerdict via synapse.workorder.review.`,
          },
        },
      ],
    };
  }

  private recordAudit(
    toolName: string,
    args: Record<string, unknown>,
    status: "COMPLETED" | "FAILED" | "DENIED",
    errorSummary: string | null,
    durationMs: number,
  ): void {
    this.deps.auditService.record({
      taskId: `mcp-${crypto.randomUUID().slice(0, 12)}`,
      actor: this.deps.boundActorId,
      operation: `mcp:${toolName}`,
      category: "system",
      input: args,
      workingDirectory: this.deps.workspaceDir,
      policyLevel: "AUTO",
      policyDecision: status === "DENIED" ? "DENIED" : "AUTO",
      approvalStatus: "not_required",
      durationMs,
      status: status === "COMPLETED" ? "COMPLETED" : status === "DENIED" ? "DENIED" : "FAILED",
      errorSummary,
    });
  }
}
