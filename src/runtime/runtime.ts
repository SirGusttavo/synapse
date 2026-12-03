import type { DestinationStream, Logger } from "pino";
import {
  type LoadConfigOptions,
  loadConfig,
  resolveGeminiApiKey,
  type SynapseConfig,
} from "../config/index.js";
import { SynapseEventBus } from "../kernel/events.js";
import type { AuditEventRecord, OperationCategory, TaskRecord } from "../kernel/types.js";
import {
  AgentGateway,
  AgentLoop,
  type AgentLoopResult,
  ContextManager,
  GeminiProvider,
  type IAgentProvider,
  ProviderManager,
  type RunAgentPromptOptions,
  ToolCallDispatcher,
  ToolSchemaConverter,
} from "../modules/agent-gateway/index.js";
import { AuditService, createSynapseLogger } from "../modules/audit/index.js";
import { CommandAnalyzer } from "../modules/command-analyzer/index.js";
import { ContextBridge } from "../modules/context-bridge/index.js";
import {
  ExecutionEngine,
  type IProcessRunner,
  NodeProcessRunner,
  ToolRegistry,
} from "../modules/execution-engine/index.js";
import { createFileTools, FileManager } from "../modules/file-manager/index.js";
import { createGitTools, GitManager } from "../modules/git-manager/index.js";
import { MemoryStore } from "../modules/memory-store/index.js";
import { Planner } from "../modules/planner/index.js";
import { ProjectRegistry } from "../modules/project-registry/index.js";
import {
  CredentialVault,
  type IApprovalHandler,
  type ICredentialVaultBackend,
  loadWorkspacePolicy,
  NonInteractiveApprovalHandler,
  type OperationPolicyRegistry,
  type PolicyDocument,
  PolicyEngine,
  redactText,
} from "../modules/security/index.js";
import {
  createShellExecTool,
  PowerShellAdapter,
  type ShellDetectionResult,
  ShellManager,
} from "../modules/shell-manager/index.js";
import { TaskManager, type TaskRunOutcome } from "../modules/task-manager/index.js";
import {
  AgentLoopTaskExecutor,
  ApprovalCenter,
  type IWorkTaskExecutor,
  WorkEngine,
} from "../modules/work-engine/index.js";
import {
  type AgentSessionRecord,
  type AuditQueryFilter,
  SqliteApprovalRepository,
  SqliteAuditRepository,
  SqliteCredentialMetadataRepository,
  SqliteMemoryRepository,
  SqliteProjectRepository,
  SqliteProviderConfigRepository,
  SqliteSessionRepository,
  SqliteTaskRepository,
  SqliteWorkRepository,
  SynapseDatabase,
} from "../storage/index.js";
import { ProjectExecutionScopeFactory } from "./project-scope.js";

export interface CreateRuntimeOptions extends LoadConfigOptions {
  approvalHandler?: IApprovalHandler | ((config: SynapseConfig) => IApprovalHandler);
  processRunner?: IProcessRunner;
  agentProvider?: IAgentProvider;
  workTaskExecutor?: IWorkTaskExecutor;
  credentialVaultBackend?: ICredentialVaultBackend;
  logDestination?: DestinationStream;
  inMemoryDb?: boolean;
  globalPolicy?: PolicyDocument | null;
  projectPolicy?: PolicyDocument | null;
  policyRegistry?: OperationPolicyRegistry;
}

export interface SystemStatusReport {
  workspaceDir: string;
  configFilePath: string | null;
  policyFilePath: string | null;
  dbPath: string;
  securityMode: SynapseConfig["security"]["mode"];
  singleFileDeletePermission: SynapseConfig["security"]["singleFileDeletePermission"];
  shell: ShellDetectionResult;
  agent: {
    provider: string;
    defaultModel: string;
    store: boolean;
    apiKeyConfigured: boolean;
  };
  registeredTools: string[];
  recentTasksCount: number;
}

export class SynapseRuntime {
  public readonly config: SynapseConfig;
  public readonly configFilePath: string | null;
  public readonly policyFilePath: string | null;
  public readonly eventBus: SynapseEventBus;
  public readonly logger: Logger;
  public readonly auditService: AuditService;
  public readonly taskManager: TaskManager;
  public readonly shellManager: ShellManager;
  public readonly fileManager: FileManager;
  public readonly gitManager: GitManager;
  public readonly toolRegistry: ToolRegistry;
  public readonly sessionRepository: SqliteSessionRepository;
  public readonly schemaConverter: ToolSchemaConverter;
  public readonly contextManager: ContextManager;
  public readonly toolDispatcher: ToolCallDispatcher;
  public readonly agentGateway: AgentGateway;
  public readonly agentLoop: AgentLoop;
  public readonly projectRegistry: ProjectRegistry;
  public readonly workRepository: SqliteWorkRepository;
  public readonly planner: Planner;
  public readonly memoryStore: MemoryStore;
  public readonly contextBridge: ContextBridge;
  public readonly workEngine: WorkEngine;
  public readonly credentialVault: CredentialVault;
  public readonly providerManager: ProviderManager;
  public readonly approvalCenter: ApprovalCenter;
  public readonly commandAnalyzer: CommandAnalyzer;

  private readonly database: SynapseDatabase;

  private constructor(params: {
    config: SynapseConfig;
    configFilePath: string | null;
    policyFilePath: string | null;
    database: SynapseDatabase;
    eventBus: SynapseEventBus;
    logger: Logger;
    auditService: AuditService;
    taskManager: TaskManager;
    shellManager: ShellManager;
    fileManager: FileManager;
    gitManager: GitManager;
    toolRegistry: ToolRegistry;
    sessionRepository: SqliteSessionRepository;
    schemaConverter: ToolSchemaConverter;
    contextManager: ContextManager;
    toolDispatcher: ToolCallDispatcher;
    agentGateway: AgentGateway;
    agentLoop: AgentLoop;
    projectRegistry: ProjectRegistry;
    workRepository: SqliteWorkRepository;
    planner: Planner;
    memoryStore: MemoryStore;
    contextBridge: ContextBridge;
    workEngine: WorkEngine;
    credentialVault: CredentialVault;
    providerManager: ProviderManager;
    approvalCenter: ApprovalCenter;
    commandAnalyzer: CommandAnalyzer;
  }) {
    this.config = params.config;
    this.configFilePath = params.configFilePath;
    this.policyFilePath = params.policyFilePath;
    this.database = params.database;
    this.eventBus = params.eventBus;
    this.logger = params.logger;
    this.auditService = params.auditService;
    this.taskManager = params.taskManager;
    this.shellManager = params.shellManager;
    this.fileManager = params.fileManager;
    this.gitManager = params.gitManager;
    this.toolRegistry = params.toolRegistry;
    this.sessionRepository = params.sessionRepository;
    this.schemaConverter = params.schemaConverter;
    this.contextManager = params.contextManager;
    this.toolDispatcher = params.toolDispatcher;
    this.agentGateway = params.agentGateway;
    this.agentLoop = params.agentLoop;
    this.projectRegistry = params.projectRegistry;
    this.workRepository = params.workRepository;
    this.planner = params.planner;
    this.memoryStore = params.memoryStore;
    this.contextBridge = params.contextBridge;
    this.workEngine = params.workEngine;
    this.credentialVault = params.credentialVault;
    this.providerManager = params.providerManager;
    this.approvalCenter = params.approvalCenter;
    this.commandAnalyzer = params.commandAnalyzer;
  }

  public static create(options: CreateRuntimeOptions = {}): SynapseRuntime {
    const loaded = loadConfig(options);
    const { config, configFilePath } = loaded;

    // Fail-closed: if .synapse/policy.jsonc exists and is invalid, ConfigError aborts initialization before opening resources
    const workspacePolicyResult =
      options.projectPolicy !== undefined
        ? { policy: options.projectPolicy, policyFilePath: null }
        : loadWorkspacePolicy(config.workspaceDir);

    const dbPath = options.inMemoryDb ? ":memory:" : config.dbPath;
    const database = new SynapseDatabase(dbPath);
    const eventBus = new SynapseEventBus();
    const logger = createSynapseLogger({
      level: config.logging.level,
      pretty: config.logging.pretty,
      destination: options.logDestination,
    });

    const taskRepository = new SqliteTaskRepository(database.db);
    const auditRepository = new SqliteAuditRepository(database.db);
    const sessionRepository = new SqliteSessionRepository(database.db);
    const projectRepository = new SqliteProjectRepository(database.db);
    const workRepository = new SqliteWorkRepository(database.db);
    const memoryRepository = new SqliteMemoryRepository(database.db);
    const providerConfigRepository = new SqliteProviderConfigRepository(database.db);
    const credentialMetaRepository = new SqliteCredentialMetadataRepository(database.db);
    const approvalRepository = new SqliteApprovalRepository(database.db);

    const auditService = new AuditService({
      repository: auditRepository,
      logger,
      eventBus,
    });

    const resolvedApprovalHandler =
      typeof options.approvalHandler === "function"
        ? options.approvalHandler(config)
        : (options.approvalHandler ?? new NonInteractiveApprovalHandler());

    const policyEngine = new PolicyEngine({
      workspaceDir: config.workspaceDir,
      securityConfig: config.security,
      approvalHandler: resolvedApprovalHandler,
      registry: options.policyRegistry,
      globalPolicy: options.globalPolicy ?? null,
      projectPolicy: workspacePolicyResult.policy,
    });

    const processRunner = options.processRunner ?? new NodeProcessRunner();
    const powerShellAdapter = new PowerShellAdapter({
      processRunner,
      preferred: config.shell.preferred,
      executionPolicy: config.shell.executionPolicy,
    });

    const shellManager = new ShellManager({
      processRunner,
      defaultAdapter: powerShellAdapter,
      extraBlockedEnvPatterns: config.security.extraBlockedEnvPatterns,
    });

    const fileManager = new FileManager({
      workspaceDir: config.workspaceDir,
      allowOutsideWorkspace: config.security.allowOutsideWorkspace,
    });

    const gitManager = new GitManager({
      processRunner,
      workspaceDir: config.workspaceDir,
      allowOutsideWorkspace: config.security.allowOutsideWorkspace,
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
      taskRepository,
      policyEngine,
      executionEngine,
      auditLogger: auditService,
      eventBus,
    });

    const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
    const contextManager = new ContextManager(sessionRepository);
    const toolDispatcher = new ToolCallDispatcher({
      sessionRepository,
      toolRegistry,
      schemaConverter,
      taskManager,
      maxToolResultChars: config.agent.maxToolResultChars,
    });

    const geminiApiKey = resolveGeminiApiKey(config.workspaceDir);
    const defaultProvider = options.agentProvider ?? new GeminiProvider({ apiKey: geminiApiKey });
    const agentGateway = new AgentGateway({
      defaultProvider,
      requestTimeoutMs: config.agent.requestTimeoutMs,
      maxRetries: config.agent.maxRetries,
    });
    const agentLoop = new AgentLoop({
      sessionRepository,
      contextManager,
      gateway: agentGateway,
      dispatcher: toolDispatcher,
      schemaConverter,
      agentConfig: config.agent,
      workspaceDir: config.workspaceDir,
    });

    // Stage 2: Work Management & Context Architecture
    const projectRegistry = new ProjectRegistry({
      repository: projectRepository,
      eventBus,
    });
    const planner = new Planner({ allowNetworkStrategies: false });
    const memoryStore = new MemoryStore({ repository: memoryRepository, eventBus });
    const contextBridge = new ContextBridge({
      projectRegistry,
      workRepository,
      memoryStore,
    });

    const projectScopeFactory = new ProjectExecutionScopeFactory({
      config,
      taskRepository,
      sessionRepository,
      auditService,
      eventBus,
      approvalHandler: resolvedApprovalHandler,
      processRunner,
      contextManager,
      agentGateway,
      globalPolicy: options.globalPolicy ?? null,
      policyRegistry: options.policyRegistry,
    });

    const workTaskExecutor: IWorkTaskExecutor =
      options.workTaskExecutor ??
      new AgentLoopTaskExecutor({
        resolveWorkspace: (projectId) => projectRegistry.resolveAuthorizedWorkspace(projectId),
        resolveAgentLoop: (workspace) => projectScopeFactory.getOrCreateScope(workspace).agentLoop,
        defaultProviderId: defaultProvider.id,
      });

    const workEngine = new WorkEngine({
      projectRegistry,
      workRepository,
      sessionRepository,
      planner,
      memoryStore,
      contextBridge,
      taskExecutor: workTaskExecutor,
      approvalHandler: resolvedApprovalHandler,
      eventBus,
      availableCapabilities: toolRegistry.list().map((t) => t.name),
    });

    // Stage 3: OS Credential Vault, Local Providers, Approval Center, Command Analyzer & Observability
    const credentialVault = new CredentialVault({
      backend: options.credentialVaultBackend,
      metadataRepository: credentialMetaRepository,
    });

    const providerManager = new ProviderManager({
      repository: providerConfigRepository,
      gateway: agentGateway,
      credentialVault,
      eventBus,
      defaultModel: config.agent.defaultModel,
    });

    const approvalCenter = new ApprovalCenter({
      repository: approvalRepository,
      eventBus,
      hooks: {
        onTaskApproved: (workId, taskId, actor) => {
          workEngine.approveTask(workId, taskId, actor);
        },
        onTaskDenied: (workId, taskId, actor, reason) => {
          workEngine.denyTask(workId, taskId, actor, reason);
        },
      },
    });

    const commandAnalyzer = new CommandAnalyzer({
      projectRegistry,
      workEngine,
      memoryStore,
      contextBridge,
      planner,
      availableCapabilities: toolRegistry.list().map((t) => t.name),
      allowNetworkStrategies: false,
    });

    // Bridge WorkEvents and AuditEvents into sanitized execution:progress telemetry & ApprovalCenter
    eventBus.on("work:event", (ev) => {
      if (
        ev.eventType === "APPROVAL_REQUESTED" ||
        (ev.eventType === "TASK_INTERRUPTED" && ev.payload.nextTaskStatus === "WAITING_APPROVAL")
      ) {
        const planTaskKey =
          typeof ev.payload.planTaskKey === "string" ? ev.payload.planTaskKey : "work.task";
        const reason =
          typeof ev.payload.reason === "string"
            ? ev.payload.reason
            : "Task requires explicit human approval or reconciliation before continuing";
        approvalCenter.requestApproval({
          workId: ev.workId,
          taskId: ev.taskId,
          projectId: ev.projectId,
          operation: `work.task:${planTaskKey}`,
          affectedResources: [ev.projectId],
          expectedImpact:
            ev.eventType === "TASK_INTERRUPTED"
              ? "Interrupted task with uncertain side effects requires reconciliation"
              : "Controlled workspace task execution",
          reason,
          requestedBy: ev.actor,
        });
      }

      const kindMap: Partial<
        Record<
          typeof ev.eventType,
          | "WORK_STARTED"
          | "TASK_STARTED"
          | "APPROVAL_REQUIRED"
          | "TASK_COMPLETED"
          | "TASK_FAILED"
          | "WORK_COMPLETED"
          | "WORK_BLOCKED"
          | "WORK_PAUSED"
          | "WORK_CANCELLED"
        >
      > = {
        WORK_STARTED: "WORK_STARTED",
        WORK_RESUMED: "WORK_STARTED",
        TASK_STARTED: "TASK_STARTED",
        APPROVAL_REQUESTED: "APPROVAL_REQUIRED",
        TASK_COMPLETED: "TASK_COMPLETED",
        TASK_FAILED: "TASK_FAILED",
        WORK_COMPLETED: "WORK_COMPLETED",
        WORK_BLOCKED: "WORK_BLOCKED",
        WORK_PAUSED: "WORK_PAUSED",
        WORK_CANCELLED: "WORK_CANCELLED",
      };
      const kind = kindMap[ev.eventType];
      if (kind) {
        eventBus.emit("execution:progress", {
          timestamp: ev.createdAt,
          kind,
          projectId: ev.projectId,
          workId: ev.workId,
          taskId: ev.taskId,
          status: ev.eventType,
          toolName: typeof ev.payload.planTaskKey === "string" ? ev.payload.planTaskKey : null,
          elapsedMs: null,
          summary: redactText(`${ev.eventType} (${ev.actor})`),
          requiresApproval: ev.eventType === "APPROVAL_REQUESTED",
          error: typeof ev.payload.error === "string" ? redactText(ev.payload.error) : null,
        });
      }
    });

    eventBus.on("audit:recorded", (audit) => {
      eventBus.emit("execution:progress", {
        timestamp: audit.timestampUtc,
        kind: "TOOL_EXECUTED",
        projectId: null,
        workId: null,
        taskId: audit.taskId,
        status: audit.status,
        toolName: audit.operation,
        elapsedMs: audit.durationMs,
        summary: redactText(`${audit.operation} -> ${audit.status} (${audit.policyDecision})`),
        requiresApproval: audit.approvalStatus === "denied",
        error: audit.errorSummary ? redactText(audit.errorSummary) : null,
      });
    });

    return new SynapseRuntime({
      config,
      configFilePath,
      policyFilePath: workspacePolicyResult.policyFilePath,
      database,
      eventBus,
      logger,
      auditService,
      taskManager,
      shellManager,
      fileManager,
      gitManager,
      toolRegistry,
      sessionRepository,
      schemaConverter,
      contextManager,
      toolDispatcher,
      agentGateway,
      agentLoop,
      projectRegistry,
      workRepository,
      planner,
      memoryStore,
      contextBridge,
      workEngine,
      credentialVault,
      providerManager,
      approvalCenter,
      commandAnalyzer,
    });
  }

  public async executeTool(
    toolName: string,
    category: OperationCategory,
    input: Record<string, unknown>,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      actor?: string;
      sessionId?: string;
      signal?: AbortSignal;
    },
  ): Promise<TaskRunOutcome> {
    const workingDirectory = options?.cwd ?? this.config.workspaceDir;
    return this.taskManager.submitAndRun(
      {
        toolName,
        category,
        input,
        workingDirectory,
        actor: options?.actor ?? "cli-operator",
        sessionId: options?.sessionId,
      },
      {
        timeoutMs: options?.timeoutMs,
        externalSignal: options?.signal,
      },
    );
  }

  public async executeShellCommand(
    command: string,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      actor?: string;
      sessionId?: string;
      signal?: AbortSignal;
    },
  ): Promise<TaskRunOutcome> {
    return this.executeTool(
      "shell.exec",
      "shell",
      {
        command,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
      options,
    );
  }

  public async runAgentPrompt(options: RunAgentPromptOptions): Promise<AgentLoopResult> {
    return this.agentLoop.run(options);
  }

  public listAgentSessions(limit = 20): AgentSessionRecord[] {
    return this.sessionRepository.listRecentSessions(limit);
  }

  public getAgentSession(sessionId: string): AgentSessionRecord | null {
    return this.sessionRepository.findSessionById(sessionId);
  }

  public deleteAgentSession(sessionId: string): boolean {
    return this.sessionRepository.deleteSession(sessionId);
  }

  public async getSystemStatus(): Promise<SystemStatusReport> {
    const shell = await this.shellManager.detectDefault();
    const recentTasks = this.taskManager.listRecentTasks(100);
    const apiKeyConfigured = Boolean(resolveGeminiApiKey(this.config.workspaceDir));

    return {
      workspaceDir: this.config.workspaceDir,
      configFilePath: this.configFilePath,
      policyFilePath: this.policyFilePath,
      dbPath: this.database.dbPath,
      securityMode: this.config.security.mode,
      singleFileDeletePermission: this.config.security.singleFileDeletePermission,
      shell,
      agent: {
        provider: this.config.agent.defaultProvider,
        defaultModel: this.config.agent.defaultModel,
        store: this.config.agent.store,
        apiKeyConfigured,
      },
      registeredTools: this.toolRegistry.list().map((tool) => tool.name),
      recentTasksCount: recentTasks.length,
    };
  }

  public queryAudit(filter?: AuditQueryFilter): AuditEventRecord[] {
    return this.auditService.query(filter);
  }

  public listRecentTasks(limit = 20): TaskRecord[] {
    return this.taskManager.listRecentTasks(limit);
  }

  public close(): void {
    this.database.close();
  }
}
