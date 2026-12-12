import path from "node:path";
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
  AnthropicProvider,
  ContextManager,
  GeminiProvider,
  type IAgentProvider,
  MetaProvider,
  OpenAIProvider,
  ProviderCredentialResolver,
  ProviderManager,
  ProviderRegistry,
  ProviderRouter,
  type RunAgentPromptOptions,
  ToolCallDispatcher,
  ToolSchemaConverter,
} from "../modules/agent-gateway/index.js";
import {
  AiExecutionEngine,
  AiResourceAccountingService,
  ModelCatalog,
  ModelIntelligenceService,
  ModelRouter,
} from "../modules/ai-intelligence/index.js";
import {
  AudioEnvironmentInspector,
  AudiovisualPipeline,
  type IAudioTranscriptionProvider,
  LocalWhisperTranscriptionProvider,
} from "../modules/audiovisual/index.js";
import { AuditService, createSynapseLogger } from "../modules/audit/index.js";
import {
  AutonomyGovernance,
  PersistentScheduler,
  ProcessLeaseManager,
  ResourceManager,
  SynapseDaemon,
} from "../modules/autonomy/index.js";
import { DailyBriefingService, NotificationCenter } from "../modules/briefing/index.js";
import {
  CommandAnalyzer,
  LlmAssistedCommandAnalysisStrategy,
} from "../modules/command-analyzer/index.js";
import {
  ComputerUseGateway,
  type IBrowserSessionDriver,
  type IDesktopAdapter,
} from "../modules/computer-use/index.js";
import { ContextBridge } from "../modules/context-bridge/index.js";
import {
  ExecutionEngine,
  type IProcessRunner,
  NodeProcessRunner,
  ToolRegistry,
} from "../modules/execution-engine/index.js";
import { createFileTools, FileManager } from "../modules/file-manager/index.js";
import { createGitTools, GitManager } from "../modules/git-manager/index.js";
import { ActorRegistry, HandoffLedgerService } from "../modules/handoff-ledger/index.js";
import {
  HandoffPackageService,
  HandoffSigningKeyManager,
} from "../modules/handoff-package/index.js";
import { KnowledgePipeline } from "../modules/knowledge-pipeline/index.js";
import { AutonomousKnowledgeRadar } from "../modules/knowledge-radar/index.js";
import { LearningIntelligenceEngine } from "../modules/learning-intelligence/index.js";
import { SynapseMcpServer } from "../modules/mcp-server/index.js";
import { MemoryStore } from "../modules/memory-store/index.js";
import {
  AgentRegistry,
  ControlledSharedContextBuilder,
  GovernedAgentRuntime,
  IntelligentAgentSelector,
  MultiAgentOrchestrator,
} from "../modules/multi-agent/index.js";
import { ObsidianBridgeService } from "../modules/obsidian-bridge/index.js";
import { LlmAssistedPlanStrategy, Planner } from "../modules/planner/index.js";
import { ProjectRegistry } from "../modules/project-registry/index.js";
import { ResearchEngine } from "../modules/research-engine/index.js";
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
  HybridKnowledgeSearch,
  type IEmbeddingProvider,
  ProviderRouterEmbeddingProvider,
  SqliteSemanticSearchAdapter,
} from "../modules/semantic-knowledge/index.js";
import {
  createShellExecTool,
  PowerShellAdapter,
  type ShellDetectionResult,
  ShellManager,
} from "../modules/shell-manager/index.js";
import { AutonomousDiagnosticsService, GoalManager } from "../modules/system-diagnostics/index.js";
import { TaskManager, type TaskRunOutcome } from "../modules/task-manager/index.js";
import { ModelBenchmarkEngine, ProviderValidationService } from "../modules/validation/index.js";
import { WindowsStartupManager } from "../modules/windows-integration/index.js";
import {
  AgentLoopTaskExecutor,
  ApprovalCenter,
  type IWorkTaskExecutor,
  WorkEngine,
} from "../modules/work-engine/index.js";
import { WorkOrderOrchestrator } from "../modules/work-order-orchestrator/index.js";
import {
  type AgentSessionRecord,
  type AuditQueryFilter,
  SqliteApprovalRepository,
  SqliteAuditRepository,
  SqliteBriefingRepository,
  SqliteComputerUseRepository,
  SqliteCredentialMetadataRepository,
  SqliteHandoffRepository,
  SqliteIntelligenceRepository,
  SqliteKnowledgeRepository,
  SqliteLearningRepository,
  SqliteLeaseRepository,
  SqliteMediaRepository,
  SqliteMemoryRepository,
  SqliteNotificationRepository,
  SqliteProjectRepository,
  SqliteProviderConfigRepository,
  SqliteResearchRepository,
  SqliteResourceRepository,
  SqliteSchedulerRepository,
  SqliteSemanticRepository,
  SqliteSessionRepository,
  SqliteStage7Repository,
  SqliteStage73Repository,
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
  fetchImpl?: typeof fetch;
  transcriptionProvider?: IAudioTranscriptionProvider;
  embeddingProvider?: IEmbeddingProvider;
  browserDriverFactory?: (opts: { allowDownloads: boolean }) => Promise<IBrowserSessionDriver>;
  desktopAdapter?: IDesktopAdapter;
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
  // Stage 4: Autonomous Operations & Knowledge Intelligence
  public readonly leaseManager: ProcessLeaseManager;
  public readonly resourceManager: ResourceManager;
  public readonly autonomyGovernance: AutonomyGovernance;
  public readonly researchEngine: ResearchEngine;
  public readonly knowledgePipeline: KnowledgePipeline;
  public readonly learningEngine: LearningIntelligenceEngine;
  public readonly notificationCenter: NotificationCenter;
  public readonly dailyBriefing: DailyBriefingService;
  public readonly knowledgeRadar: AutonomousKnowledgeRadar;
  public readonly scheduler: PersistentScheduler;
  public readonly daemon: SynapseDaemon;
  // Stage 5: Local AI Intelligence, Audiovisual, Semantic Search, Computer Use & Windows System
  public readonly providerRouter: ProviderRouter;
  public readonly semanticAdapter: SqliteSemanticSearchAdapter;
  public readonly hybridSearch: HybridKnowledgeSearch;
  public readonly audiovisualPipeline: AudiovisualPipeline;
  public readonly computerUseGateway: ComputerUseGateway;
  public readonly windowsStartupManager: WindowsStartupManager;
  public readonly goalManager: GoalManager;
  public readonly diagnosticsService: AutonomousDiagnosticsService;
  // Stage 6: Ecosystem Integration, Agent Identity & Multi-Agent Handoff Ledger
  public readonly handoffRepository: SqliteHandoffRepository;
  public readonly actorRegistry: ActorRegistry;
  public readonly handoffLedger: HandoffLedgerService;
  public readonly handoffSigningKeys: HandoffSigningKeyManager;
  public readonly handoffPackage: HandoffPackageService;
  public readonly obsidianBridge: ObsidianBridgeService;
  public readonly workOrderOrchestrator: WorkOrderOrchestrator;
  // Stage 7: AI Intelligence, Provider Infrastructure & Multi-Agent Orchestration
  public readonly stage7Repository: SqliteStage7Repository;
  public readonly providerCredentialResolver: ProviderCredentialResolver;
  public readonly providerRegistry: ProviderRegistry;
  public readonly modelCatalog: ModelCatalog;
  public readonly modelRouter: ModelRouter;
  public readonly aiResourceAccounting: AiResourceAccountingService;
  public readonly aiExecutionEngine: AiExecutionEngine;
  public readonly agentRegistry: AgentRegistry;
  public readonly sharedContextBuilder: ControlledSharedContextBuilder;
  public readonly agentRuntime: GovernedAgentRuntime;
  public readonly multiAgentOrchestrator: MultiAgentOrchestrator;
  // Stage 7.3: Real Provider Validation, Model Intelligence History & Stage 8.2 Agent Assignment
  public readonly stage73Repository: SqliteStage73Repository;
  public readonly modelIntelligence: ModelIntelligenceService;
  public readonly providerValidation: ProviderValidationService;
  public readonly modelBenchmarkEngine: ModelBenchmarkEngine;
  public readonly intelligentAgentSelector: IntelligentAgentSelector;

  private readonly database: SynapseDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly projectScopeFactory: ProjectExecutionScopeFactory;

  private constructor(params: {
    config: SynapseConfig;
    configFilePath: string | null;
    policyFilePath: string | null;
    database: SynapseDatabase;
    policyEngine: PolicyEngine;
    projectScopeFactory: ProjectExecutionScopeFactory;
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
    leaseManager: ProcessLeaseManager;
    resourceManager: ResourceManager;
    autonomyGovernance: AutonomyGovernance;
    researchEngine: ResearchEngine;
    knowledgePipeline: KnowledgePipeline;
    learningEngine: LearningIntelligenceEngine;
    notificationCenter: NotificationCenter;
    dailyBriefing: DailyBriefingService;
    knowledgeRadar: AutonomousKnowledgeRadar;
    scheduler: PersistentScheduler;
    daemon: SynapseDaemon;
    providerRouter: ProviderRouter;
    semanticAdapter: SqliteSemanticSearchAdapter;
    hybridSearch: HybridKnowledgeSearch;
    audiovisualPipeline: AudiovisualPipeline;
    computerUseGateway: ComputerUseGateway;
    windowsStartupManager: WindowsStartupManager;
    goalManager: GoalManager;
    diagnosticsService: AutonomousDiagnosticsService;
    handoffRepository: SqliteHandoffRepository;
    actorRegistry: ActorRegistry;
    handoffLedger: HandoffLedgerService;
    handoffSigningKeys: HandoffSigningKeyManager;
    handoffPackage: HandoffPackageService;
    obsidianBridge: ObsidianBridgeService;
    workOrderOrchestrator: WorkOrderOrchestrator;
    stage7Repository: SqliteStage7Repository;
    providerCredentialResolver: ProviderCredentialResolver;
    providerRegistry: ProviderRegistry;
    modelCatalog: ModelCatalog;
    modelRouter: ModelRouter;
    aiResourceAccounting: AiResourceAccountingService;
    aiExecutionEngine: AiExecutionEngine;
    agentRegistry: AgentRegistry;
    sharedContextBuilder: ControlledSharedContextBuilder;
    agentRuntime: GovernedAgentRuntime;
    multiAgentOrchestrator: MultiAgentOrchestrator;
    stage73Repository: SqliteStage73Repository;
    modelIntelligence: ModelIntelligenceService;
    providerValidation: ProviderValidationService;
    modelBenchmarkEngine: ModelBenchmarkEngine;
    intelligentAgentSelector: IntelligentAgentSelector;
  }) {
    this.config = params.config;
    this.configFilePath = params.configFilePath;
    this.policyFilePath = params.policyFilePath;
    this.database = params.database;
    this.policyEngine = params.policyEngine;
    this.projectScopeFactory = params.projectScopeFactory;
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
    this.leaseManager = params.leaseManager;
    this.resourceManager = params.resourceManager;
    this.autonomyGovernance = params.autonomyGovernance;
    this.researchEngine = params.researchEngine;
    this.knowledgePipeline = params.knowledgePipeline;
    this.learningEngine = params.learningEngine;
    this.notificationCenter = params.notificationCenter;
    this.dailyBriefing = params.dailyBriefing;
    this.knowledgeRadar = params.knowledgeRadar;
    this.scheduler = params.scheduler;
    this.daemon = params.daemon;
    this.providerRouter = params.providerRouter;
    this.semanticAdapter = params.semanticAdapter;
    this.hybridSearch = params.hybridSearch;
    this.audiovisualPipeline = params.audiovisualPipeline;
    this.computerUseGateway = params.computerUseGateway;
    this.windowsStartupManager = params.windowsStartupManager;
    this.goalManager = params.goalManager;
    this.diagnosticsService = params.diagnosticsService;
    this.handoffRepository = params.handoffRepository;
    this.actorRegistry = params.actorRegistry;
    this.handoffLedger = params.handoffLedger;
    this.handoffSigningKeys = params.handoffSigningKeys;
    this.handoffPackage = params.handoffPackage;
    this.obsidianBridge = params.obsidianBridge;
    this.workOrderOrchestrator = params.workOrderOrchestrator;
    this.stage7Repository = params.stage7Repository;
    this.providerCredentialResolver = params.providerCredentialResolver;
    this.providerRegistry = params.providerRegistry;
    this.modelCatalog = params.modelCatalog;
    this.modelRouter = params.modelRouter;
    this.aiResourceAccounting = params.aiResourceAccounting;
    this.aiExecutionEngine = params.aiExecutionEngine;
    this.agentRegistry = params.agentRegistry;
    this.sharedContextBuilder = params.sharedContextBuilder;
    this.agentRuntime = params.agentRuntime;
    this.multiAgentOrchestrator = params.multiAgentOrchestrator;
    this.stage73Repository = params.stage73Repository;
    this.modelIntelligence = params.modelIntelligence;
    this.providerValidation = params.providerValidation;
    this.modelBenchmarkEngine = params.modelBenchmarkEngine;
    this.intelligentAgentSelector = params.intelligentAgentSelector;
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
    eventBus.setErrorHandler((event, err) => {
      logger.warn(
        {
          event: String(event),
          error: redactText(err instanceof Error ? err.message : String(err)),
        },
        "EventBus listener error isolated",
      );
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
    const handoffRepository = new SqliteHandoffRepository(database.db);
    const actorRegistry = new ActorRegistry(handoffRepository);
    actorRegistry.ensureDefaultPrincipals();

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

    const credentialVault = new CredentialVault({
      backend: options.credentialVaultBackend,
      metadataRepository: credentialMetaRepository,
    });
    const providerCredentialResolver = new ProviderCredentialResolver({
      credentialVault,
    });

    const geminiApiKey = resolveGeminiApiKey(config.workspaceDir);
    const defaultProvider =
      options.agentProvider ??
      new GeminiProvider({
        apiKey: geminiApiKey,
        resolveApiKey: () =>
          providerCredentialResolver.resolveApiKey("gemini") ??
          resolveGeminiApiKey(config.workspaceDir) ??
          null,
        hasApiKey: () =>
          providerCredentialResolver.inspectCredential("gemini").configured ||
          Boolean(resolveGeminiApiKey(config.workspaceDir)),
      });
    const agentGateway = new AgentGateway({
      defaultProvider,
      requestTimeoutMs: config.agent.requestTimeoutMs,
      maxRetries: config.agent.maxRetries,
    });
    if (!options.agentProvider) {
      agentGateway.registerProvider(
        new OpenAIProvider({
          resolveApiKey: providerCredentialResolver.createKeyAccessor("openai"),
          hasApiKey: providerCredentialResolver.createConfiguredChecker("openai"),
          timeoutMs: config.agent.requestTimeoutMs,
          fetchImpl: options.fetchImpl,
        }),
      );
      agentGateway.registerProvider(
        new AnthropicProvider({
          resolveApiKey: providerCredentialResolver.createKeyAccessor("anthropic"),
          hasApiKey: providerCredentialResolver.createConfiguredChecker("anthropic"),
          timeoutMs: config.agent.requestTimeoutMs,
          fetchImpl: options.fetchImpl,
        }),
      );
      agentGateway.registerProvider(
        new MetaProvider({
          resolveApiKey: providerCredentialResolver.createKeyAccessor("meta"),
          hasApiKey: providerCredentialResolver.createConfiguredChecker("meta"),
          timeoutMs: config.agent.requestTimeoutMs,
          fetchImpl: options.fetchImpl,
        }),
      );
    }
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

    const defaultAgentTaskExecutor = options.workTaskExecutor
      ? null
      : new AgentLoopTaskExecutor({
          resolveWorkspace: (projectId) => projectRegistry.resolveAuthorizedWorkspace(projectId),
          resolveAgentLoop: (workspace) =>
            projectScopeFactory.getOrCreateScope(workspace).agentLoop,
          defaultProviderId: options.agentProvider ? defaultProvider.id : undefined,
        });
    const workTaskExecutor: IWorkTaskExecutor =
      options.workTaskExecutor ?? (defaultAgentTaskExecutor as AgentLoopTaskExecutor);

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
    const providerManager = new ProviderManager({
      repository: providerConfigRepository,
      gateway: agentGateway,
      credentialVault,
      eventBus,
      defaultModel: config.agent.defaultModel,
    });

    const approvalCenter = new ApprovalCenter({
      repository: approvalRepository,
      governanceRepository: handoffRepository,
      actorLookup: actorRegistry,
      runInTransaction: (fn) => database.transaction(fn),
      eventBus,
      hooks: {
        onTaskApproved: (workId, taskId, actor) => {
          workEngine.approveTask(workId, taskId, actor, { viaApprovalCenter: true });
        },
        onTaskDenied: (workId, taskId, actor, reason) => {
          workEngine.denyTask(workId, taskId, actor, reason);
        },
      },
    });
    workEngine.setApprovalCenter(approvalCenter);

    const handoffLedger = new HandoffLedgerService({
      repository: handoffRepository,
      actorRegistry,
      auditService,
      eventBus,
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
      if (ev.eventType === "TASK_INTERRUPTED" && ev.payload.nextTaskStatus === "WAITING_APPROVAL") {
        const existingPending = approvalCenter
          .listApprovals({ workId: ev.workId, status: "PENDING" })
          .find((a) => a.taskId === ev.taskId);
        if (!existingPending) {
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
            expectedImpact: "Interrupted task with uncertain side effects requires reconciliation",
            reason,
            requestedBy: ev.actor,
          });
        }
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

    // Stage 4 & 5: Autonomous Operations, Local AI Intelligence, Audiovisual, Semantic Search, Computer Use & Windows
    const leaseRepository = new SqliteLeaseRepository(database.db);
    const schedulerRepository = new SqliteSchedulerRepository(database.db);
    const resourceRepository = new SqliteResourceRepository(database.db);
    const researchRepository = new SqliteResearchRepository(database.db);
    const knowledgeRepository = new SqliteKnowledgeRepository(database.db);
    const learningRepository = new SqliteLearningRepository(database.db);
    const briefingRepository = new SqliteBriefingRepository(database.db);
    const notificationRepository = new SqliteNotificationRepository(database.db);
    const intelligenceRepository = new SqliteIntelligenceRepository(database.db);
    const mediaRepository = new SqliteMediaRepository(database.db);
    const semanticRepository = new SqliteSemanticRepository(database.db);
    const computerUseRepository = new SqliteComputerUseRepository(database.db);

    const leaseManager = new ProcessLeaseManager(leaseRepository);
    const resourceManager = new ResourceManager(resourceRepository);
    const autonomyGovernance = new AutonomyGovernance();

    // Enforce allowPaidProviders: false centrally inside AgentGateway
    agentGateway.setPaidAllowedCheck(() => resourceManager.getLimits().allowPaidProviders);

    const providerRouter = new ProviderRouter({
      providerManager,
      gateway: agentGateway,
      intelligenceRepository,
      eventBus,
      allowPaidProviders: () => resourceManager.getLimits().allowPaidProviders,
      onUsageRecorded: (ev) => {
        resourceManager.recordUsage({
          providerId: ev.providerId,
          workId: ev.workId,
          category: "WORK",
          durationMs: ev.durationMs,
          tokensUsed: ev.totalTokens,
          estimatedCostUsd: ev.estimatedCostUsd,
        });
      },
    });

    // Wire ProviderRouter & honest LLM usage telemetry across AgentLoop, ProjectExecutionScopeFactory, and AgentLoopTaskExecutor
    const recordAgentLoopUsage = (ev: {
      providerId: string;
      durationMs: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
    }) => {
      resourceManager.recordUsage({
        providerId: ev.providerId,
        category: "WORK",
        durationMs: ev.durationMs,
        tokensUsed: ev.totalTokens,
        estimatedCostUsd: ev.estimatedCostUsd,
      });
    };
    agentLoop.setProviderRouter(providerRouter);
    agentLoop.setUsageRecorder(recordAgentLoopUsage);
    projectScopeFactory.setProviderRouter(providerRouter);
    projectScopeFactory.setUsageRecorder(recordAgentLoopUsage);
    defaultAgentTaskExecutor?.setProviderRouter(providerRouter);

    // Register local-LLM-assisted strategies (deterministic remains default/fallback offline)
    planner.registerStrategy(new LlmAssistedPlanStrategy({ router: providerRouter }));
    commandAnalyzer.registerStrategy(
      new LlmAssistedCommandAnalysisStrategy({ router: providerRouter }),
    );

    const embeddingProvider =
      options.embeddingProvider ?? new ProviderRouterEmbeddingProvider(providerRouter);
    const semanticAdapter = new SqliteSemanticSearchAdapter({
      semanticRepository,
      knowledgeRepository,
      embeddingProvider,
      eventBus,
    });
    const hybridSearch = new HybridKnowledgeSearch({
      knowledgeRepository,
      semanticRepository,
      semanticAdapter,
    });

    // Wire HybridKnowledgeSearch into ContextBridge with strict project isolation and provenance
    contextBridge.setKnowledgeRetriever(async ({ projectId, query, limit }) => {
      const result = await hybridSearch.search({
        query,
        projectId,
        limit,
        mode: "HYBRID",
      });
      return result.hits
        .filter((h) => {
          if (h.item.contentAccessMode === "INACCESSIBLE") return false;
          const itemPid =
            typeof h.item.metadata?.projectId === "string" &&
            h.item.metadata.projectId.trim().length > 0
              ? h.item.metadata.projectId.trim()
              : null;
          return itemPid === null || itemPid === projectId;
        })
        .map((h) => ({
          id: h.item.id,
          title: h.item.title,
          summary: h.item.extraction.summary || h.snippet,
          sourceUrl: h.item.canonicalUrl,
          accessMode: h.item.contentAccessMode,
          matchReasons: h.matchReasons,
        }));
    });

    const researchEngine = new ResearchEngine({
      repository: researchRepository,
      resourceManager,
      eventBus,
      fetchImpl: options.fetchImpl,
    });

    const knowledgePipeline = new KnowledgePipeline({
      knowledgeRepository,
      researchRepository,
      resourceManager,
      eventBus,
      semanticAdapter,
      providerRouter,
    });

    const audioInspector = new AudioEnvironmentInspector({
      modelsDir: path.join(config.workspaceDir, ".synapse", "models", "whisper"),
    });
    const audiovisualPipeline = new AudiovisualPipeline({
      mediaRepository,
      researchRepository,
      knowledgePipeline,
      inspector: audioInspector,
      transcriptionProvider:
        options.transcriptionProvider ?? new LocalWhisperTranscriptionProvider(audioInspector),
      resourceManager,
      providerRouter,
      eventBus,
      workspaceDir: config.workspaceDir,
      resolveProjectRoot: (projectId) =>
        projectRegistry.resolveAuthorizedWorkspace(projectId).canonicalRootPath,
    });

    const computerUseGateway = new ComputerUseGateway({
      repository: computerUseRepository,
      screenshotsDir: path.join(config.workspaceDir, ".synapse", "screenshots"),
      approvalCenter,
      actorRegistry,
      auditService,
      resourceManager,
      eventBus,
      driverFactory: options.browserDriverFactory,
      desktopAdapter: options.desktopAdapter,
    });

    const windowsStartupManager = new WindowsStartupManager({
      repository: computerUseRepository,
      workspacePath: config.workspaceDir,
      eventBus,
    });

    const goalManager = new GoalManager(intelligenceRepository, eventBus);

    const learningEngine = new LearningIntelligenceEngine({
      learningRepository,
      knowledgeRepository,
      eventBus,
    });

    const notificationCenter = new NotificationCenter(notificationRepository, eventBus);

    const dailyBriefing = new DailyBriefingService({
      briefingRepository,
      researchRepository,
      knowledgeRepository,
      learningRepository,
      schedulerRepository,
      workEngine,
      approvalCenter,
      providerManager,
      mediaRepository,
      semanticRepository,
      computerUseRepository,
      intelligenceRepository,
      notificationCenter,
      eventBus,
    });

    const knowledgeRadar = new AutonomousKnowledgeRadar({
      autonomyGovernance,
      researchEngine,
      knowledgePipeline,
      learningEngine,
      briefingService: dailyBriefing,
      notificationCenter,
      commandAnalyzer,
      audiovisualPipeline,
      semanticAdapter,
      hybridSearch,
    });

    const scheduler = new PersistentScheduler({
      repository: schedulerRepository,
      leaseManager,
      resourceManager,
      autonomyGovernance,
      auditService,
      workspaceDir: config.workspaceDir,
      eventBus,
      dispatcher: async ({ schedule, signal }) => {
        if (schedule.jobKind === "KNOWLEDGE_RADAR") {
          const sourceIds = Array.isArray(schedule.payload.sourceIds)
            ? schedule.payload.sourceIds.filter((s): s is string => typeof s === "string")
            : undefined;
          const goalIds = Array.isArray(schedule.payload.goalIds)
            ? schedule.payload.goalIds.filter((s): s is string => typeof s === "string")
            : undefined;
          const report = await knowledgeRadar.runCycle({
            autonomyMode: schedule.autonomyMode,
            sourceIds,
            goalIds,
            generateBriefing: schedule.payload.generateBriefing !== false,
            forceAll: schedule.payload.forceAll === true,
            signal,
          });
          return {
            summary: `Radar polled ${report.sourcesPolled} source(s): ${report.discoveredCount} discovered, ${report.knowledgeCreated} created, ${report.goalsUpdated} goal(s) updated.`,
          };
        }

        if (schedule.jobKind === "DAILY_BRIEFING") {
          const b = dailyBriefing.generate({ notify: true });
          return { summary: `Generated ${b.title}` };
        }

        if (schedule.jobKind === "LEARNING_REVIEW") {
          const goals = learningEngine.listGoals("ACTIVE");
          let updated = 0;
          for (const g of goals) {
            learningEngine.syncKnowledgeAndExercises(g.id, []);
            updated += 1;
          }
          return { summary: `Reviewed ${updated} active learning goal(s).` };
        }

        // WORK_PLAN: Always routes through existing WorkEngine (never runs tools directly!)
        const targetProjectId =
          schedule.projectId ?? projectRegistry.listProjects({ status: "ACTIVE" })[0]?.id;
        if (!targetProjectId) {
          return {
            summary: "Skipped scheduled WORK_PLAN: no active registered project available.",
          };
        }
        const created = workEngine.createWork({
          projectId: targetProjectId,
          title: schedule.name,
          objective: schedule.objective,
          priority: "MEDIUM",
          actor: "scheduler",
        });
        await workEngine.planWork(created.id, { actor: "scheduler" });

        if (schedule.autonomyMode === "EXECUTE") {
          const snap = await workEngine.runWork(created.id, {
            actor: "scheduler",
            providerId: schedule.allowedProviderId ?? undefined,
            interactiveApproval: false,
            signal,
          });
          return {
            workId: created.id,
            waitingApproval: snap.work.status === "BLOCKED",
            summary: `Scheduled work '${created.title}' finished run cycle with status ${snap.work.status}.`,
          };
        }

        return {
          workId: created.id,
          waitingApproval: schedule.autonomyMode === "PREPARE",
          summary: `Scheduled work '${created.title}' planned and ready in ${schedule.autonomyMode} mode (awaiting operator run).`,
        };
      },
    });

    knowledgeRadar.attachScheduler(scheduler);

    const diagnosticsService = new AutonomousDiagnosticsService({
      providerManager,
      providerRouter,
      leaseManager,
      scheduler,
      resourceManager,
      audiovisualPipeline,
      hybridSearch,
      computerUseGateway,
      windowsStartupManager,
      eventBus,
    });

    const daemon = new SynapseDaemon({
      workspaceDir: config.workspaceDir,
      leaseManager,
      leaseRepository,
      scheduler,
      auditService,
      eventBus,
      recoverInterruptedWorks: async () => {
        const running = workEngine.listWorks({ status: "RUNNING", limit: 50 });
        let recovered = 0;
        for (const w of running) {
          await workEngine.resumeWork(w.id, {
            actor: "daemon-recovery",
            interactiveApproval: false,
          });
          recovered += 1;
        }
        return recovered;
      },
    });
    scheduler.setDaemonAutonomyModeProvider(() => daemon.getStatus().autonomyMode);

    const handoffSigningKeys = new HandoffSigningKeyManager({
      credentialVault,
      actorRegistry,
      trustStorePath: options.inMemoryDb
        ? null
        : path.join(path.dirname(dbPath), "handoff-trust-store.json"),
    });

    const handoffPackage = new HandoffPackageService({
      workspaceDir: config.workspaceDir,
      actorRegistry,
      handoffLedger,
      projectRegistry,
      signingKeyManager: handoffSigningKeys,
      auditService,
    });

    const obsidianBridge = new ObsidianBridgeService({
      workspaceDir: config.workspaceDir,
      actorRegistry,
      handoffLedger,
      projectRegistry,
      knowledgePipeline,
      auditService,
      eventBus,
    });

    const workOrderOrchestrator = new WorkOrderOrchestrator({
      handoffRepository,
      handoffLedger,
      actorRegistry,
      workEngine,
      approvalCenter,
      projectRegistry,
      auditService,
      eventBus,
      workspaceDir: config.workspaceDir,
    });

    // Stage 7 & 7.3: AI Intelligence, Provider Infrastructure, Validation & Multi-Agent Orchestration
    const stage7Repository = new SqliteStage7Repository(database);
    const stage73Repository = new SqliteStage73Repository(database);
    const modelIntelligence = new ModelIntelligenceService({
      repository: stage73Repository,
    });
    const providerRegistry = new ProviderRegistry({
      gateway: agentGateway,
      providerManager,
    });
    const modelCatalog = new ModelCatalog({
      repository: stage7Repository,
    });
    const modelRouter = new ModelRouter({
      catalog: modelCatalog,
      providerRegistry,
      isPaidAllowed: () => resourceManager.getLimits().allowPaidProviders,
      allowedProviders: () => resourceManager.getLimits().allowedProviders,
      eventBus,
      modelIntelligence,
    });
    const aiResourceAccounting = new AiResourceAccountingService({
      resourceManager,
      repository: stage7Repository,
      eventBus,
    });
    const aiExecutionEngine = new AiExecutionEngine({
      gateway: agentGateway,
      providerRegistry,
      catalog: modelCatalog,
      router: modelRouter,
      accounting: aiResourceAccounting,
      auditService,
    });
    const providerValidation = new ProviderValidationService({
      providerRegistry,
      providerManager,
      gateway: agentGateway,
      modelCatalog,
      modelRouter,
      executionEngine: aiExecutionEngine,
      accounting: aiResourceAccounting,
      repository: stage73Repository,
      auditService,
    });
    const modelBenchmarkEngine = new ModelBenchmarkEngine(aiExecutionEngine, modelIntelligence);
    const agentRegistry = new AgentRegistry({
      actorRegistry,
      repository: stage7Repository,
      auditService,
    });
    const intelligentAgentSelector = new IntelligentAgentSelector({
      agentRegistry,
      actorRegistry,
      modelRouter,
      modelIntelligence,
    });
    // Invalidate provider & model health caches immediately whenever provider configuration or credentials change
    eventBus.on("provider:updated", (cfg) => {
      providerRegistry.invalidateHealth(cfg.id);
      modelCatalog.health.reset(cfg.id);
    });
    const sharedContextBuilder = new ControlledSharedContextBuilder(contextBridge);
    const agentRuntime = new GovernedAgentRuntime({
      agentRegistry,
      actorRegistry,
      aiExecutionEngine,
      contextBuilder: sharedContextBuilder,
      auditService,
    });
    const multiAgentOrchestrator = new MultiAgentOrchestrator({
      agentRegistry,
      agentRuntime,
      actorRegistry,
      handoffLedger,
      projectRegistry,
      workEngine,
      approvalCenter,
      workOrderOrchestrator,
      autonomyGovernance,
      repository: stage7Repository,
      auditService,
      eventBus,
    });

    // Bridge key runtime lifecycle events into persistent Notification Center
    eventBus.on("work:event", (ev) => {
      if (ev.eventType === "WORK_COMPLETED") {
        notificationCenter.notify({
          kind: "WORK_COMPLETED",
          priority: "LOW",
          title: `Trabalho concluído (${ev.workId.slice(0, 8)})`,
          message: `O trabalho ${ev.workId} foi concluído com sucesso.`,
          entityType: "work",
          entityId: ev.workId,
        });
      } else if (ev.eventType === "WORK_FAILED") {
        notificationCenter.notify({
          kind: "EXECUTION_FAILED",
          priority: "HIGH",
          title: `Falha em trabalho (${ev.workId.slice(0, 8)})`,
          message: `O trabalho ${ev.workId} falhou e requer revisão.`,
          entityType: "work",
          entityId: ev.workId,
        });
      } else if (ev.eventType === "APPROVAL_REQUESTED") {
        notificationCenter.notify({
          kind: "APPROVAL_REQUIRED",
          priority: "HIGH",
          title: `Aprovação humana necessária (${ev.workId.slice(0, 8)})`,
          message: `Uma tarefa do trabalho ${ev.workId} aguarda aprovação explícita no Approval Center.`,
          entityType: "work",
          entityId: ev.workId,
        });
      }
    });

    return new SynapseRuntime({
      config,
      configFilePath,
      policyFilePath: workspacePolicyResult.policyFilePath,
      database,
      policyEngine,
      projectScopeFactory,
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
      leaseManager,
      resourceManager,
      autonomyGovernance,
      researchEngine,
      knowledgePipeline,
      learningEngine,
      notificationCenter,
      dailyBriefing,
      knowledgeRadar,
      scheduler,
      daemon,
      providerRouter,
      semanticAdapter,
      hybridSearch,
      audiovisualPipeline,
      computerUseGateway,
      windowsStartupManager,
      goalManager,
      diagnosticsService,
      handoffRepository,
      actorRegistry,
      handoffLedger,
      handoffSigningKeys,
      handoffPackage,
      obsidianBridge,
      workOrderOrchestrator,
      stage7Repository,
      providerCredentialResolver,
      providerRegistry,
      modelCatalog,
      modelRouter,
      aiResourceAccounting,
      aiExecutionEngine,
      agentRegistry,
      sharedContextBuilder,
      agentRuntime,
      multiAgentOrchestrator,
      stage73Repository,
      modelIntelligence,
      providerValidation,
      modelBenchmarkEngine,
      intelligentAgentSelector,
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

  public createMcpServer(options?: {
    actorId?: string;
    rateLimitMaxPerMinute?: number;
    duplicateCallWindowMs?: number;
    maxDuplicateCallsInWindow?: number;
  }): SynapseMcpServer {
    return new SynapseMcpServer({
      workspaceDir: this.config.workspaceDir,
      boundActorId: options?.actorId ?? "antigravity-implementer",
      actorRegistry: this.actorRegistry,
      handoffLedger: this.handoffLedger,
      projectRegistry: this.projectRegistry,
      workEngine: this.workEngine,
      auditService: this.auditService,
      diagnosticsService: this.diagnosticsService,
      policyEngine: this.policyEngine,
      resolvePolicyEngine: (projectId) => {
        if (!projectId) return this.policyEngine;
        const ws = this.projectRegistry.resolveAuthorizedWorkspace(projectId);
        return this.projectScopeFactory.getOrCreateScope(ws).policyEngine;
      },
      extraBlockedEnvPatterns: this.config.security.extraBlockedEnvPatterns,
      getSystemStatus: () => ({
        workspaceDir: this.config.workspaceDir,
        securityMode: this.config.security.mode,
        allowPaidProviders: this.providerRouter.isPaidAllowed(),
        registeredToolsCount: this.toolRegistry.list().length,
        projectsCount: this.projectRegistry.listProjects().length,
        workOrdersCount: this.handoffLedger.listWorkOrders({ limit: 200 }).length,
      }),
      rateLimitMaxPerMinute: options?.rateLimitMaxPerMinute,
      duplicateCallWindowMs: options?.duplicateCallWindowMs,
      maxDuplicateCallsInWindow: options?.maxDuplicateCallsInWindow,
    });
  }

  /**
   * Async graceful shutdown: stops daemon, cancels active scheduler runs and LLM streams,
   * awaits Computer Use session teardown, clears cached scopes and listeners, then closes SQLite.
   */
  public async dispose(): Promise<void> {
    try {
      await this.daemon.stop();
    } catch {
      // Non-fatal during shutdown
    }
    this.scheduler.abortAllRuns("Runtime disposing");
    this.providerRouter.cancelAllStreams("Runtime disposing");
    this.multiAgentOrchestrator.cancelAllActiveRuns("Runtime disposing");
    this.aiExecutionEngine.cancelAll();
    try {
      await this.computerUseGateway.stopAllSessions("Runtime disposing");
    } catch {
      // Non-fatal during shutdown
    }
    this.workOrderOrchestrator.dispose();
    this.projectScopeFactory.clearScopes();
    this.eventBus.clear();
    this.database.close();
  }

  /**
   * Synchronous teardown for callers that cannot await. Detaches live browser drivers
   * without firing post-close SQLite writes, aborts active runs/streams, clears listeners,
   * and closes SQLite cleanly. Prefer `await runtime.dispose()` when async is available.
   */
  public close(): void {
    this.workOrderOrchestrator.dispose();
    this.scheduler.abortAllRuns("Runtime closing");
    this.providerRouter.cancelAllStreams("Runtime closing");
    this.multiAgentOrchestrator.cancelAllActiveRuns("Runtime closing");
    this.aiExecutionEngine.cancelAll();
    this.computerUseGateway.closeLiveDriversDetached();
    this.projectScopeFactory.clearScopes();
    this.eventBus.clear();
    this.database.close();
  }
}
