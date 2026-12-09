import crypto from "node:crypto";
import { CommandAnalyzerError, ValidationError } from "../../kernel/errors.js";
import type {
  CommandIntentType,
  CommandProposedAction,
  CommandRiskLevel,
  NaturalCommandAnalysis,
} from "../../kernel/stage3-types.js";
import type {
  ProjectRecord,
  WorkItemRecord,
  WorkPlan,
  WorkTaskRecord,
} from "../../kernel/work-types.js";
import type { IContextBridge } from "../context-bridge/index.js";
import type { IMemoryStore } from "../memory-store/index.js";
import type { IPlanner } from "../planner/index.js";
import type { IProjectRegistry } from "../project-registry/index.js";
import { redactText } from "../security/index.js";
import type { WorkEngine } from "../work-engine/index.js";
import {
  NaturalCommandAnalysisSchema,
  type NaturalCommandInput,
  NaturalCommandInputSchema,
} from "./schemas.js";

export interface CommandAnalysisContext {
  input: string;
  explicitProjectId?: string;
  projects: ProjectRecord[];
  projectRegistry: IProjectRegistry;
  workEngine: WorkEngine;
  memoryStore: IMemoryStore;
  contextBridge: IContextBridge;
  planner: IPlanner;
  availableCapabilities: string[];
}

export interface ICommandAnalysisStrategy {
  readonly id: string;
  readonly requiresNetwork: boolean;
  analyze(context: CommandAnalysisContext): Promise<NaturalCommandAnalysis>;
}

const QUERY_PATTERNS =
  /^\s*(me explique|explique|como est[aá]|qual o status|status|resuma|mostre|liste|quais s[aã]o|o que temos|how is|explain|what is the status|summarize|show|list)\b/i;

const ANALYZE_PATTERNS =
  /\b(analis[ae]r?|inspecion[ae]r?|audit[ae]r?|revis[ae]r?|identifi(que|car)|mape[ae]r?|diagnosticar|oportunidades de melhoria|analyze|inspect|audit|review)\b/i;

const DESTRUCTIVE_PATTERNS =
  /\b(delet[ae]r?|apag[ae]r?|remov[ae]r?|exclu[ia]r?|limp[ae]r?|reset|drop|force|push|deploy|publish|publicar|delete|remove|wipe|clean)\b/i;

const MUTATE_PATTERNS =
  /\b(organiz[ae]r?|cri[ae]r?|escrev[ae]r?|edit[ae]r?|alter[ae]r?|modific[ae]r?|refator[ae]r?|corrig[ia]r?|implement[ae]r?|atualiz[ae]r?|migr[ae]r?|mover|renomear|organize|create|write|edit|refactor|fix|implement|update|move|rename)\b/i;

const MEMORY_PATTERNS = /\b(mem[oó]ria|memory|lembrar|esquecer|invalidar mem[oó]ria)\b/i;
const PROVIDER_PATTERNS =
  /\b(ollama|provedor|provider|modelo local|credencial|vault|chave de api)\b/i;

function resolveProjectFromInput(
  input: string,
  projects: readonly ProjectRecord[],
  explicitProjectId?: string,
): ProjectRecord | null {
  if (explicitProjectId) {
    return projects.find((p) => p.id === explicitProjectId) ?? null;
  }

  const lower = input.toLowerCase();
  // Sort longest project name first so specific names win over shorter substrings
  const sorted = [...projects]
    .filter((p) => p.status === "ACTIVE")
    .sort((a, b) => b.name.length - a.name.length);

  for (const project of sorted) {
    const nameLower = project.name.toLowerCase();
    if (nameLower.length >= 2 && lower.includes(nameLower)) {
      return project;
    }
    if (lower.includes(project.id.toLowerCase())) {
      return project;
    }
  }

  // If user says "deste projeto" / "this project" and there is exactly 1 active project, resolve it safely
  if (/\b(deste projeto|nesse projeto|neste projeto|this project|current project)\b/i.test(input)) {
    if (sorted.length === 1) {
      return sorted[0] ?? null;
    }
  }

  return null;
}

function buildGroundedStatusResponse(
  project: ProjectRecord | null,
  projects: readonly ProjectRecord[],
  workEngine: WorkEngine,
  memoryStore: IMemoryStore,
): string {
  const lines: string[] = [];

  if (project) {
    const works = workEngine.listWorks({ projectId: project.id, limit: 10 });
    const memories = memoryStore.listByProject(project.id, { limit: 6 });
    const activeCount = works.filter((w) =>
      ["PLANNING", "READY", "RUNNING", "PAUSED", "BLOCKED"].includes(w.status),
    ).length;
    const completedCount = works.filter((w) => w.status === "COMPLETED").length;

    lines.push(`Estado verificado do projeto "${project.name}" (${project.id}):`);
    lines.push(`- Workspace autorizado: ${project.rootPath} (status: ${project.status})`);
    lines.push(
      `- Trabalhos registrados: ${works.length} total (${activeCount} ativos, ${completedCount} concluidos).`,
    );

    if (works.length > 0) {
      lines.push("- Trabalhos recentes:");
      for (const w of works.slice(0, 5)) {
        lines.push(`  • [${w.status}] ${w.title} — ${w.objective}`);
      }
    }

    if (memories.length > 0) {
      lines.push(`- Memorias relevantes (${memories.length}):`);
      for (const m of memories.slice(0, 4)) {
        lines.push(`  • [${m.category} | ${m.origin}] ${m.title}: ${m.content.slice(0, 140)}`);
      }
    } else {
      lines.push("- Nenhuma memoria registrada para este projeto ainda.");
    }
  } else {
    const allWorks = workEngine.listWorks({ limit: 10 });
    lines.push("Resumo verificado do workspace SYNAPSE:");
    lines.push(
      `- Projetos ativos registrados: ${projects.filter((p) => p.status === "ACTIVE").length}`,
    );
    for (const p of projects.slice(0, 5)) {
      lines.push(`  • ${p.name} (${p.status}) — ${p.rootPath}`);
    }
    lines.push(`- Trabalhos recentes no runtime: ${allWorks.length}`);
    for (const w of allWorks.slice(0, 5)) {
      lines.push(`  • [${w.status}] ${w.title} (projeto: ${w.projectId})`);
    }
  }

  return redactText(lines.join("\n"));
}

/**
 * Offline, deterministic natural-language Command Analyzer strategy.
 * Transforms user requests into structured intent, risk assessment, context check,
 * and validated WorkPlan proposals WITHOUT directly executing any tools.
 */
export class DeterministicCommandAnalysisStrategy implements ICommandAnalysisStrategy {
  public readonly id = "deterministic-nl";
  public readonly requiresNetwork = false;

  public async analyze(context: CommandAnalysisContext): Promise<NaturalCommandAnalysis> {
    const cleanInput = redactText(context.input.trim());
    const resolvedProject = resolveProjectFromInput(
      cleanInput,
      context.projects,
      context.explicitProjectId,
    );

    const isQuery = QUERY_PATTERNS.test(cleanInput);
    const isDestructive = DESTRUCTIVE_PATTERNS.test(cleanInput);
    const isMutate = MUTATE_PATTERNS.test(cleanInput);
    const isAnalyze = ANALYZE_PATTERNS.test(cleanInput);
    const isMemory = MEMORY_PATTERNS.test(cleanInput);
    const isProvider = PROVIDER_PATTERNS.test(cleanInput);

    let intent: CommandIntentType = "UNKNOWN";
    let scope: NaturalCommandAnalysis["scope"] = "informational";
    let riskLevel: CommandRiskLevel = "LOW";
    let requiresApproval = false;
    let proposedAction: CommandProposedAction = "REQUEST_CLARIFICATION";
    let confidence = 0.55;
    const constraints: string[] = [];
    const risks: string[] = [];
    const requiredPermissions: string[] = [];
    const missingInformation: string[] = [];
    let proposedPlan: WorkPlan | null = null;
    let queryResponse: string | null = null;

    if (isQuery && !isMutate && !isDestructive) {
      intent = "QUERY_STATUS";
      scope = "informational";
      riskLevel = "LOW";
      requiresApproval = false;
      proposedAction = "ANSWER_ONLY";
      confidence = 0.88;
      requiredPermissions.push("read:runtime_state", "read:memory_store");
      queryResponse = buildGroundedStatusResponse(
        resolvedProject,
        context.projects,
        context.workEngine,
        context.memoryStore,
      );
    } else if (isProvider && !isMutate && !isAnalyze) {
      intent = "MANAGE_PROVIDER";
      scope = "informational";
      riskLevel = "LOW";
      proposedAction = "NAVIGATE_SETTINGS";
      confidence = 0.8;
      queryResponse =
        "Use a area Providers para configurar endpoints locais (Ollama / OpenAI-compatible), testar disponibilidade e selecionar o modelo padrao.";
    } else if (isMemory && !isMutate && !isDestructive && !isAnalyze) {
      intent = "MANAGE_MEMORY";
      scope = "informational";
      riskLevel = "LOW";
      proposedAction = "ANSWER_ONLY";
      confidence = 0.8;
      queryResponse = buildGroundedStatusResponse(
        resolvedProject,
        context.projects,
        context.workEngine,
        context.memoryStore,
      );
    } else if (isDestructive || isMutate) {
      intent = "MODIFY_WORKSPACE";
      scope = isDestructive ? "destructive" : "mutating";
      riskLevel = isDestructive ? "CRITICAL" : "HIGH";
      requiresApproval = true;
      confidence = 0.85;
      requiredPermissions.push("file.read", "file.edit");
      if (isDestructive) {
        requiredPermissions.push("file.delete (HUMAN_APPROVAL)");
        risks.push(
          "A solicitacao envolve operacoes potencialmente destrutivas ou irreversiveis; aprovacao humana explicita e obrigatoria.",
        );
      } else {
        requiredPermissions.push("file.move / file.create (POLICY_CONTROLLED)");
        risks.push(
          "A solicitacao pode modificar ou mover arquivos no workspace do projeto; aprovacao humana explicita e recomendada antes da execucao.",
        );
      }
      if (!resolvedProject) {
        proposedAction = "REQUEST_CLARIFICATION";
        missingInformation.push(
          "Nenhum projeto registrado correspondente foi identificado. Selecione ou registre o projeto alvo antes de gerar o plano.",
        );
      } else {
        proposedAction = "PROPOSE_WORK_PLAN";
        const ctxInput = {
          projectId: resolvedProject.id,
          query: cleanInput,
          maxChars: 4_000,
        };
        const ctxBundle = context.contextBridge.buildContextWithKnowledge
          ? await context.contextBridge.buildContextWithKnowledge(ctxInput)
          : context.contextBridge.buildContext(ctxInput);
        const validated = await context.planner.createPlan({
          project: resolvedProject,
          objective: cleanInput,
          contextSummary: ctxBundle.systemInstruction,
          constraints,
          availableCapabilities: context.availableCapabilities,
        });
        proposedPlan = validated.plan;
        risks.push(...validated.plan.risks);
      }
    } else if (isAnalyze) {
      intent = "ANALYZE_PROJECT";
      scope = "read-only";
      riskLevel = "LOW";
      requiresApproval = true;
      confidence = 0.9;
      constraints.push("read-only");
      requiredPermissions.push("file.list (AUTO)", "file.read (AUTO)", "git.status (AUTO)");
      if (!resolvedProject) {
        proposedAction = "REQUEST_CLARIFICATION";
        missingInformation.push(
          "O projeto mencionado nao esta registrado no ProjectRegistry. Registre-o primeiro em Projects ou informe qual projeto registrado analisar.",
        );
      } else {
        proposedAction = "PROPOSE_WORK_PLAN";
        const ctxInput = {
          projectId: resolvedProject.id,
          query: cleanInput,
          maxChars: 4_000,
        };
        const ctxBundle = context.contextBridge.buildContextWithKnowledge
          ? await context.contextBridge.buildContextWithKnowledge(ctxInput)
          : context.contextBridge.buildContext(ctxInput);
        const validated = await context.planner.createPlan({
          project: resolvedProject,
          objective: cleanInput,
          contextSummary: ctxBundle.systemInstruction,
          constraints: ["read-only"],
          availableCapabilities: context.availableCapabilities,
        });
        proposedPlan = validated.plan;
      }
    } else {
      intent = "UNKNOWN";
      scope = "informational";
      riskLevel = "LOW";
      proposedAction = "REQUEST_CLARIFICATION";
      confidence = 0.35;
      missingInformation.push(
        "Nao foi possivel determinar com seguranca se voce deseja apenas consultar o estado, analisar um projeto em modo somente leitura ou executar alteracoes.",
      );
      if (!resolvedProject && context.projects.length > 0) {
        missingInformation.push("Especifique o projeto alvo registrado.");
      }
    }

    return {
      id: crypto.randomUUID(),
      rawInput: cleanInput,
      intent,
      confidence,
      resolvedProjectId: resolvedProject?.id ?? null,
      resolvedProjectName: resolvedProject?.name ?? null,
      objective: cleanInput,
      scope,
      constraints,
      riskLevel,
      risks: [...new Set(risks)],
      requiredPermissions: [...new Set(requiredPermissions)],
      requiresApproval,
      missingInformation,
      proposedAction,
      proposedPlan,
      queryResponse,
      strategy: this.id,
      analyzedAt: new Date().toISOString(),
    };
  }
}

export interface CommandAnalyzerOptions {
  projectRegistry: IProjectRegistry;
  workEngine: WorkEngine;
  memoryStore: IMemoryStore;
  contextBridge: IContextBridge;
  planner: IPlanner;
  availableCapabilities?: string[];
  defaultStrategy?: ICommandAnalysisStrategy;
  allowNetworkStrategies?: boolean;
}

export interface CommitProposalOptions {
  approved: boolean;
  actor: string;
  title?: string;
}

/**
 * Natural Language Command Analyzer converting user requests into structured intents,
 * grounded status responses, or validated WorkPlan proposals.
 * Security invariant: CommandAnalyzer NEVER executes tools directly; approved proposals
 * are handed off strictly to WorkEngine + PolicyEngine.
 */
export class CommandAnalyzer {
  private readonly projectRegistry: IProjectRegistry;
  private readonly workEngine: WorkEngine;
  private readonly memoryStore: IMemoryStore;
  private readonly contextBridge: IContextBridge;
  private readonly planner: IPlanner;
  private readonly availableCapabilities: string[];
  private readonly strategies = new Map<string, ICommandAnalysisStrategy>();
  private readonly defaultStrategyId: string;
  private readonly allowNetworkStrategies: boolean;
  private readonly recentAnalyses = new Map<string, NaturalCommandAnalysis>();

  constructor(options: CommandAnalyzerOptions) {
    this.projectRegistry = options.projectRegistry;
    this.workEngine = options.workEngine;
    this.memoryStore = options.memoryStore;
    this.contextBridge = options.contextBridge;
    this.planner = options.planner;
    this.availableCapabilities = options.availableCapabilities ?? [];
    const defaultStrat = options.defaultStrategy ?? new DeterministicCommandAnalysisStrategy();
    this.strategies.set(defaultStrat.id, defaultStrat);
    this.defaultStrategyId = defaultStrat.id;
    this.allowNetworkStrategies = options.allowNetworkStrategies ?? false;
  }

  public registerStrategy(strategy: ICommandAnalysisStrategy): void {
    this.strategies.set(strategy.id, strategy);
  }

  public async analyze(rawInput: NaturalCommandInput): Promise<NaturalCommandAnalysis> {
    const parsed = NaturalCommandInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ValidationError("Invalid natural language command input", {
        details: { issues: parsed.error.issues },
      });
    }

    const strategyId = parsed.data.strategyId ?? this.defaultStrategyId;
    const strategy = this.strategies.get(strategyId);
    if (!strategy) {
      throw new CommandAnalyzerError(`Unknown command analysis strategy '${strategyId}'`);
    }
    if (strategy.requiresNetwork && !this.allowNetworkStrategies) {
      throw new CommandAnalyzerError(
        `Command analysis strategy '${strategyId}' requires network access and is disabled unless explicitly opted in`,
      );
    }

    const projects = this.projectRegistry.listProjects({ includeArchived: false });
    const result = await strategy.analyze({
      input: parsed.data.input,
      explicitProjectId: parsed.data.projectId,
      projects,
      projectRegistry: this.projectRegistry,
      workEngine: this.workEngine,
      memoryStore: this.memoryStore,
      contextBridge: this.contextBridge,
      planner: this.planner,
      availableCapabilities: this.availableCapabilities,
    });

    const validated = NaturalCommandAnalysisSchema.safeParse(result);
    if (!validated.success) {
      throw new CommandAnalyzerError("Command analysis failed schema validation", {
        details: { issues: validated.error.issues },
      });
    }

    // Keep bounded in-memory cache of recent proposals for approval handoff
    this.recentAnalyses.set(validated.data.id, validated.data);
    if (this.recentAnalyses.size > 100) {
      const oldestKey = this.recentAnalyses.keys().next().value;
      if (oldestKey) {
        this.recentAnalyses.delete(oldestKey);
      }
    }

    return validated.data;
  }

  public getAnalysisById(id: string): NaturalCommandAnalysis | null {
    return this.recentAnalyses.get(id) ?? null;
  }

  /**
   * Commits an approved proposal into a persisted WorkItem + planned tasks via WorkEngine.
   * Requires explicit human approval (`approved === true`).
   */
  public async commitProposal(
    analysisId: string,
    options: CommitProposalOptions,
  ): Promise<{ work: WorkItemRecord; tasks: WorkTaskRecord[] }> {
    if (!options.approved) {
      throw new CommandAnalyzerError(
        "Explicit human approval (approved: true) is required before creating a work from a proposal",
      );
    }

    const analysis = this.recentAnalyses.get(analysisId);
    if (!analysis) {
      throw new CommandAnalyzerError(`Command analysis proposal '${analysisId}' not found`);
    }
    if (analysis.proposedAction !== "PROPOSE_WORK_PLAN") {
      throw new CommandAnalyzerError(
        `Analysis '${analysisId}' is not a work plan proposal (action: ${analysis.proposedAction})`,
      );
    }
    if (!analysis.resolvedProjectId) {
      throw new CommandAnalyzerError(
        `Analysis '${analysisId}' has no resolved project; select a registered project first`,
      );
    }

    const title =
      options.title?.trim() ||
      (analysis.objective.length > 72
        ? `${analysis.objective.slice(0, 69)}...`
        : analysis.objective);

    const priority =
      analysis.riskLevel === "CRITICAL"
        ? "CRITICAL"
        : analysis.riskLevel === "HIGH"
          ? "HIGH"
          : "MEDIUM";

    const work = this.workEngine.createWork({
      projectId: analysis.resolvedProjectId,
      title,
      objective: analysis.objective,
      description: `Created from Command Analyzer proposal ${analysis.id} (intent=${analysis.intent}, scope=${analysis.scope}, risk=${analysis.riskLevel}).`,
      priority,
      actor: options.actor,
      metadata: {
        source: "command-analyzer",
        analysisId: analysis.id,
        intent: analysis.intent,
        riskLevel: analysis.riskLevel,
      },
    });

    return this.workEngine.planWork(work.id, {
      constraints: analysis.constraints,
      actor: options.actor,
    });
  }
}
