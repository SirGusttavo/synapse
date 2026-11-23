import type {
  PlannedStage,
  PlannedTask,
  ProjectRecord,
  WorkPlan,
  WorkPriority,
} from "../../kernel/work-types.js";

export interface PlanGenerationInput {
  project: ProjectRecord;
  objective: string;
  description?: string;
  priority?: WorkPriority;
  contextSummary?: string;
  constraints?: string[];
  availableCapabilities?: string[];
}

export interface IPlanStrategy {
  readonly id: string;
  readonly requiresNetwork: boolean;
  generatePlan(input: PlanGenerationInput): Promise<WorkPlan>;
}

const MUTATION_KEYWORDS =
  /\b(implement|implementar|create|criar|write|escrever|edit|editar|modify|modificar|refactor|refatorar|fix|corrigir|update|atualizar|add|adicionar|build|construir|migrate|migrar)\b/i;

const DESTRUCTIVE_OR_EXTERNAL_KEYWORDS =
  /\b(delete|deletar|remove|remover|push|deploy|publish|publicar|drop|reset|force|production|produ[cç][aã]o)\b/i;

const NETWORK_OR_CLOUD_KEYWORDS =
  /\b(deploy|cloud|nuvem|publish|publicar|api externa|external api|vector db|banco vetorial|webhook|sync)\b/i;

const AMBIGUITY_MARKERS = /\b(tbd|todo|a definir|indefinido|\?\?\?)\b/i;

function hasConstraint(constraints: readonly string[], pattern: RegExp): boolean {
  return constraints.some((c) => pattern.test(c));
}

function hasCapability(capabilities: readonly string[], prefixOrName: string): boolean {
  if (capabilities.length === 0) {
    return true;
  }
  return capabilities.some((c) => c === prefixOrName || c.startsWith(`${prefixOrName}.`));
}

/**
 * Deterministic, zero-API, provider-independent planning strategy.
 * Always produces a schema-valid, inspectable DAG of stages and tasks tailored
 * to the objective, project metadata, constraints, and available capabilities.
 */
export class DeterministicPlanStrategy implements IPlanStrategy {
  public readonly id = "deterministic";
  public readonly requiresNetwork = false;

  public async generatePlan(input: PlanGenerationInput): Promise<WorkPlan> {
    const combinedText = `${input.objective} ${input.description ?? ""}`.trim();
    const constraints = input.constraints ?? [];
    const capabilities = input.availableCapabilities ?? [];
    const basePriority: WorkPriority = input.priority ?? "MEDIUM";

    const isReadOnlyConstraint = hasConstraint(constraints, /read[-_ ]?only|somente[-_ ]leitura/i);
    const isNoNetworkConstraint = hasConstraint(
      constraints,
      /no[-_ ]?network|offline|sem[-_ ]rede/i,
    );
    const asksMutation = MUTATION_KEYWORDS.test(combinedText);
    const asksDestructiveOrExternal = DESTRUCTIVE_OR_EXTERNAL_KEYWORDS.test(combinedText);
    const asksNetworkOrCloud = NETWORK_OR_CLOUD_KEYWORDS.test(combinedText);
    const isUnderspecified =
      input.objective.trim().length < 20 || AMBIGUITY_MARKERS.test(combinedText);

    const canWriteFiles =
      !isReadOnlyConstraint &&
      (hasCapability(capabilities, "file.create") ||
        hasCapability(capabilities, "file.edit") ||
        hasCapability(capabilities, "file.write"));
    const canRunShell = !isReadOnlyConstraint && hasCapability(capabilities, "shell.exec");
    const canReadFiles = hasCapability(capabilities, "file.read");
    const canInspectGit = hasCapability(capabilities, "git.status");

    const stages: PlannedStage[] = [
      {
        id: "stage-discovery",
        title: "Descoberta e Leitura de Contexto",
        description: `Coletar estado atual e estrutura verificável do projeto '${input.project.name}'.`,
        order: 1,
      },
      {
        id: "stage-analysis",
        title: "Análise e Organização",
        description: "Consolidar descobertas, pendências, riscos e critérios de execução.",
        order: 2,
      },
    ];

    if (asksMutation || asksDestructiveOrExternal) {
      stages.push({
        id: "stage-execution",
        title: "Execução Controlada e Verificação",
        description:
          "Aplicar alterações autorizadas dentro dos limites de governança e validar resultados.",
        order: 3,
      });
    }

    const tasks: PlannedTask[] = [];
    const risks: string[] = [];
    const approvalRequirements: string[] = [];
    const impossibleTasks: Array<{ taskKey: string; reason: string }> = [];
    const informationGaps: Array<{ taskKey: string; questions: string[] }> = [];

    // Independent Task 1: Workspace & structure inspection
    tasks.push({
      key: "inspect-structure",
      stageId: "stage-discovery",
      title: `Inspecionar estrutura do projeto ${input.project.name}`,
      description: `Mapear diretórios principais, arquivos de configuração e estrutura do projeto em modo somente leitura para embasar: ${input.objective}`,
      priority: basePriority === "LOW" ? "MEDIUM" : basePriority,
      sequence: 1,
      dependencies: [],
      acceptanceCriteria: [
        "Estrutura principal de diretórios e arquivos mapeada sem modificações.",
        "Evidências observadas registradas separadamente de inferências.",
      ],
      requiresApproval: false,
      approvalReason: null,
      hasSideEffects: false,
      impossibleInEnvironment: !canReadFiles,
      impossibleReason: !canReadFiles
        ? "Capacidade de leitura de arquivos (file.read) não está disponível no ambiente atual."
        : null,
      suggestedTools: ["file.list", "file.read"],
    });

    if (!canReadFiles) {
      impossibleTasks.push({
        taskKey: "inspect-structure",
        reason: "Capacidade de leitura de arquivos (file.read) ausente no ambiente atual.",
      });
    }

    // Independent Task 2: Context, documentation & repository state review (can run independently of task 1)
    tasks.push({
      key: "review-docs-and-state",
      stageId: "stage-discovery",
      title: "Revisar documentação, histórico e estado atual",
      description:
        "Ler documentação existente, verificar estado de versionamento (se aplicável) e recuperar memórias persistidas relevantes do projeto.",
      priority: basePriority,
      sequence: 2,
      dependencies: [],
      acceptanceCriteria: [
        "Documentação disponível e estado atual consolidados.",
        "Pendências explícitas e problemas conhecidos identificados.",
      ],
      requiresApproval: false,
      approvalReason: null,
      hasSideEffects: false,
      suggestedTools: canInspectGit ? ["file.read", "git.status", "git.log"] : ["file.read"],
    });

    // Sequential Task 3: Prioritize findings and produce structured execution plan / synthesis
    const gapQuestions: string[] = [];
    if (isUnderspecified) {
      gapQuestions.push(
        "Qual é o critério exato de escopo ou entrega esperada para este objetivo?",
        "Existem restrições de prazo, arquivos protegidos ou aprovações específicas a considerar?",
      );
    }

    tasks.push({
      key: "synthesize-findings",
      stageId: "stage-analysis",
      title: "Consolidar diagnóstico, prioridades e plano de ação",
      description: `Cruzar as evidências coletadas das tarefas iniciais para responder integralmente ao objetivo: ${input.objective}`,
      priority: "HIGH",
      sequence: 3,
      dependencies: ["inspect-structure", "review-docs-and-state"],
      acceptanceCriteria: [
        "Pendências e descobertas organizadas por prioridade.",
        "Riscos, bloqueios e próximos passos claramente documentados.",
      ],
      requiresApproval: false,
      approvalReason: null,
      hasSideEffects: false,
      needsMoreInfo: gapQuestions.length > 0,
      missingInfoQuestions: gapQuestions.length > 0 ? gapQuestions : undefined,
      suggestedTools: [],
    });

    if (gapQuestions.length > 0) {
      informationGaps.push({
        taskKey: "synthesize-findings",
        questions: gapQuestions,
      });
      risks.push(
        "Objetivo fornecido possui lacunas ou marcadores de indefinição que podem exigir esclarecimento humano.",
      );
    }

    // Optional Execution Stage tasks if objective requests mutations or external actions
    if (asksMutation) {
      const mutationImpossible = isReadOnlyConstraint || !canWriteFiles;
      const impossibleReason = isReadOnlyConstraint
        ? "Ambiente configurado com restrição estrita 'read-only'; alterações em arquivos não são permitidas."
        : !canWriteFiles
          ? "Capacidade 'file.write' indisponível no conjunto de capacidades autorizadas."
          : null;

      tasks.push({
        key: "apply-authorized-changes",
        stageId: "stage-execution",
        title: "Aplicar alterações autorizadas no workspace do projeto",
        description: `Executar as modificações planejadas para atender ao objetivo '${input.objective}', respeitando PolicyEngine e WorkspaceGuard.`,
        priority: "HIGH",
        sequence: 4,
        dependencies: ["synthesize-findings"],
        acceptanceCriteria: [
          "Alterações aplicadas estritamente dentro do diretório autorizado do projeto.",
          "Nenhuma regra de segurança ou política local violada.",
        ],
        requiresApproval: true,
        approvalReason:
          "Operação com efeitos colaterais no workspace exige aprovação humana explícita.",
        hasSideEffects: true,
        impossibleInEnvironment: mutationImpossible,
        impossibleReason,
        suggestedTools: ["file.create", "file.edit"],
      });

      approvalRequirements.push(
        "Tarefa 'apply-authorized-changes' requer aprovação humana antes da execução por possuir efeitos colaterais.",
      );
      risks.push(
        "Modificações no workspace possuem efeitos colaterais e exigem reconciliação em caso de interrupção.",
      );

      if (mutationImpossible && impossibleReason) {
        impossibleTasks.push({
          taskKey: "apply-authorized-changes",
          reason: impossibleReason,
        });
      }

      tasks.push({
        key: "verify-changes",
        stageId: "stage-execution",
        title: "Verificar integridade e resultados após alterações",
        description:
          "Executar verificações de consistência, testes ou inspeções necessárias para confirmar que os critérios de conclusão foram satisfeitos.",
        priority: "MEDIUM",
        sequence: 5,
        dependencies: ["apply-authorized-changes"],
        acceptanceCriteria: [
          "Resultados verificados e registrados no histórico do trabalho.",
          "Relatório final consolidado sem inconsistências.",
        ],
        requiresApproval: false,
        approvalReason: null,
        hasSideEffects: false,
        impossibleInEnvironment: false,
        suggestedTools: canRunShell ? ["shell.exec", "file.read"] : ["file.read"],
      });
    }

    if (asksDestructiveOrExternal) {
      const seq = tasks.length + 1;
      const depKey = asksMutation ? "verify-changes" : "synthesize-findings";
      const externalImpossible = isNoNetworkConstraint && asksNetworkOrCloud;
      const impossibleReason = externalImpossible
        ? "Operação externa/rede bloqueada pela restrição 'no-network' ativa no ambiente."
        : isReadOnlyConstraint
          ? "Operação destrutiva/externa bloqueada pela restrição 'read-only' ativa no ambiente."
          : null;

      tasks.push({
        key: "controlled-external-or-destructive-action",
        stageId: asksMutation ? "stage-execution" : "stage-analysis",
        title: "Revisar e autorizar operação sensível ou externa",
        description:
          "Validar pré-condições de segurança e obter aprovação humana explícita antes de qualquer operação destrutiva ou externa.",
        priority: "CRITICAL",
        sequence: seq,
        dependencies: [depKey],
        acceptanceCriteria: [
          "Aprovação humana registrada ou operação explicitamente cancelada/adiada.",
        ],
        requiresApproval: true,
        approvalReason:
          "Objetivo menciona operação destrutiva ou externa (delete/push/deploy/publish); aprovação humana obrigatória.",
        hasSideEffects: true,
        impossibleInEnvironment: impossibleReason !== null,
        impossibleReason,
        suggestedTools: [],
      });

      approvalRequirements.push(
        "Tarefa 'controlled-external-or-destructive-action' exige aprovação humana explícita por envolver ação destrutiva ou externa.",
      );
      risks.push(
        "Objetivo envolve operação de alto impacto (destrutiva ou externa) que não pode ser executada automaticamente.",
      );

      if (impossibleReason) {
        impossibleTasks.push({
          taskKey: "controlled-external-or-destructive-action",
          reason: impossibleReason,
        });
      }
    }

    const completionCriteria = [
      "Todas as tarefas obrigatórias concluídas ou explicitamente reconciliadas.",
      "Resultados persistidos no WorkRepository e sintetizados no WorkReport final.",
      `Isolamento estrito do projeto '${input.project.name}' preservado durante toda a execução.`,
    ];

    if (isReadOnlyConstraint) {
      risks.push(
        "Execução restrita a modo somente leitura; alterações em disco estão desabilitadas.",
      );
    }

    return {
      version: 1,
      strategy: this.id,
      summary: `Plano determinístico estruturado (${tasks.length} tarefas em ${stages.length} etapas) para o projeto '${input.project.name}': ${input.objective}`,
      stages,
      tasks,
      completionCriteria,
      risks,
      approvalRequirements,
      impossibleTasks,
      informationGaps,
      generatedAt: new Date().toISOString(),
    };
  }
}
