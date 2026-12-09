import crypto from "node:crypto";
import type { SynapseConfig } from "../config/index.js";
import type { SynapseEventBus } from "../kernel/events.js";
import {
  type AgentGateway,
  AgentLoop,
  type AgentLoopUsageEvent,
  type ContextManager,
  type IAgentLoopProviderRouter,
  ToolCallDispatcher,
  ToolSchemaConverter,
} from "../modules/agent-gateway/index.js";
import type { AuditService } from "../modules/audit/index.js";
import {
  ExecutionEngine,
  type IProcessRunner,
  ToolRegistry,
} from "../modules/execution-engine/index.js";
import { createFileTools, FileManager } from "../modules/file-manager/index.js";
import { createGitTools, GitManager } from "../modules/git-manager/index.js";
import type { AuthorizedProjectWorkspace } from "../modules/project-registry/index.js";
import {
  type IApprovalHandler,
  type OperationPolicyRegistry,
  type PolicyDocument,
  PolicyEngine,
} from "../modules/security/index.js";
import {
  createShellExecTool,
  PowerShellAdapter,
  ShellManager,
} from "../modules/shell-manager/index.js";
import { TaskManager } from "../modules/task-manager/index.js";
import type { ISessionRepository, ITaskRepository } from "../storage/index.js";

export interface ProjectExecutionScope {
  projectId: string;
  canonicalRootPath: string;
  policyEngine: PolicyEngine;
  taskManager: TaskManager;
  toolRegistry: ToolRegistry;
  agentLoop: AgentLoop;
}

export interface ProjectExecutionScopeFactoryOptions {
  config: SynapseConfig;
  taskRepository: ITaskRepository;
  sessionRepository: ISessionRepository;
  auditService: AuditService;
  eventBus: SynapseEventBus;
  approvalHandler: IApprovalHandler;
  processRunner: IProcessRunner;
  contextManager: ContextManager;
  agentGateway: AgentGateway;
  globalPolicy: PolicyDocument | null;
  policyRegistry?: OperationPolicyRegistry;
  providerRouter?: IAgentLoopProviderRouter;
  onUsageRecorded?: (event: AgentLoopUsageEvent) => void;
}

/**
 * Builds isolated, per-project execution scopes sharing the central SQLite database,
 * audit logger, and AgentGateway, while enforcing strict per-project WorkspaceGuard,
 * PolicyEngine (global + project .synapse/policy.jsonc), FileManager, GitManager,
 * and independent WorkspaceLock confinement.
 */
export class ProjectExecutionScopeFactory {
  private readonly options: ProjectExecutionScopeFactoryOptions;
  private readonly scopes = new Map<string, ProjectExecutionScope>();
  private providerRouter?: IAgentLoopProviderRouter;
  private onUsageRecorded?: (event: AgentLoopUsageEvent) => void;

  constructor(options: ProjectExecutionScopeFactoryOptions) {
    this.options = options;
    this.providerRouter = options.providerRouter;
    this.onUsageRecorded = options.onUsageRecorded;
  }

  public setProviderRouter(router: IAgentLoopProviderRouter): void {
    this.providerRouter = router;
    for (const scope of this.scopes.values()) {
      scope.agentLoop.setProviderRouter(router);
    }
  }

  public setUsageRecorder(recorder: (event: AgentLoopUsageEvent) => void): void {
    this.onUsageRecorded = recorder;
    for (const scope of this.scopes.values()) {
      scope.agentLoop.setUsageRecorder(recorder);
    }
  }

  public clearScopes(): void {
    this.scopes.clear();
  }

  public getOrCreateScope(workspace: AuthorizedProjectWorkspace): ProjectExecutionScope {
    const policyDigest = crypto
      .createHash("sha256")
      .update(JSON.stringify(workspace.projectPolicy ?? null))
      .digest("hex");
    const cacheKey = `${workspace.project.id}::${workspace.canonicalRootPath}::${policyDigest}`;
    const existing = this.scopes.get(cacheKey);
    if (existing) {
      return existing;
    }

    const { config } = this.options;
    // Project-scoped execution always enforces strict workspace confinement
    const scopedSecurityConfig = {
      ...config.security,
      allowOutsideWorkspace: false,
    };

    const policyEngine = new PolicyEngine({
      workspaceDir: workspace.canonicalRootPath,
      securityConfig: scopedSecurityConfig,
      approvalHandler: this.options.approvalHandler,
      registry: this.options.policyRegistry,
      globalPolicy: this.options.globalPolicy,
      projectPolicy: workspace.projectPolicy,
    });

    const powerShellAdapter = new PowerShellAdapter({
      processRunner: this.options.processRunner,
      preferred: config.shell.preferred,
      executionPolicy: config.shell.executionPolicy,
    });

    const shellManager = new ShellManager({
      processRunner: this.options.processRunner,
      defaultAdapter: powerShellAdapter,
      extraBlockedEnvPatterns: config.security.extraBlockedEnvPatterns,
    });

    const fileManager = new FileManager({
      workspaceDir: workspace.canonicalRootPath,
      allowOutsideWorkspace: false,
    });

    const gitManager = new GitManager({
      processRunner: this.options.processRunner,
      workspaceDir: workspace.canonicalRootPath,
      allowOutsideWorkspace: false,
      extraBlockedEnvPatterns: config.security.extraBlockedEnvPatterns,
    });

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createShellExecTool(shellManager));
    for (const fileTool of createFileTools(fileManager)) {
      toolRegistry.register(fileTool);
    }
    for (const gitTool of createGitTools(gitManager)) {
      toolRegistry.register(gitTool);
    }

    const executionEngine = new ExecutionEngine({
      registry: toolRegistry,
      defaultTimeoutMs: config.shell.timeoutMs,
      defaultMaxOutputBytes: config.shell.maxOutputBytes,
    });

    const taskManager = new TaskManager({
      taskRepository: this.options.taskRepository,
      policyEngine,
      executionEngine,
      auditLogger: this.options.auditService,
      eventBus: this.options.eventBus,
    });

    const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
    const toolDispatcher = new ToolCallDispatcher({
      sessionRepository: this.options.sessionRepository,
      toolRegistry,
      schemaConverter,
      taskManager,
      maxToolResultChars: config.agent.maxToolResultChars,
    });

    const agentLoop = new AgentLoop({
      sessionRepository: this.options.sessionRepository,
      contextManager: this.options.contextManager,
      gateway: this.options.agentGateway,
      dispatcher: toolDispatcher,
      schemaConverter,
      agentConfig: config.agent,
      workspaceDir: workspace.canonicalRootPath,
      providerRouter: this.providerRouter,
      onUsageRecorded: this.onUsageRecorded,
    });

    const scope: ProjectExecutionScope = {
      projectId: workspace.project.id,
      canonicalRootPath: workspace.canonicalRootPath,
      policyEngine,
      taskManager,
      toolRegistry,
      agentLoop,
    };

    this.scopes.set(cacheKey, scope);
    return scope;
  }
}
