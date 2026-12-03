import crypto from "node:crypto";
import { z } from "zod";
import { LearningError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  CompetencyStatus,
  ExerciseKind,
  ExerciseSubmissionRecord,
  KnowledgeItemRecord,
  LearningAdaptationRecord,
  LearningGoalRecord,
  LearningProgressRecord,
  StudyExerciseRecord,
  StudyModuleRecord,
  StudyPlanRecord,
} from "../../kernel/stage4-types.js";
import type { SqliteKnowledgeRepository, SqliteLearningRepository } from "../../storage/index.js";

export const CreateLearningGoalSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    description: z.string().trim().max(2_000).optional().default(""),
    currentLevel: z.enum(["BEGINNER", "INTERMEDIATE", "ADVANCED"]).optional().default("BEGINNER"),
    targetLevel: z.enum(["INTERMEDIATE", "ADVANCED", "EXPERT"]).optional().default("INTERMEDIATE"),
    deadline: z.string().datetime().nullable().optional(),
    weeklyHours: z.number().int().min(1).max(60).optional().default(5),
    priority: z.enum(["LOW", "MEDIUM", "HIGH"]).optional().default("MEDIUM"),
    successCriteria: z.array(z.string().trim().min(1).max(300)).max(15).optional().default([]),
    topicIds: z.array(z.string().trim().min(1).max(128)).max(20).optional().default([]),
  })
  .strict();

export type CreateLearningGoalInput = z.input<typeof CreateLearningGoalSchema>;

export const SubmitExerciseAnswerSchema = z
  .object({
    answer: z.string().trim().min(1).max(10_000),
  })
  .strict();

interface CurriculumBlueprint {
  pattern: RegExp;
  modules: Array<{
    title: string;
    prerequisites: string[];
    objectives: string[];
    deliverables: string[];
    evaluationCriteria: string[];
    estimatedHours: number;
    exerciseKind: ExerciseKind;
    keywords: string[];
  }>;
}

const DOMAIN_BLUEPRINTS: CurriculumBlueprint[] = [
  {
    pattern: /\b(engenharia de dados|data engineer|etl|elt|data warehouse|pipeline)\b/i,
    modules: [
      {
        title: "Fundamentos de Python para Dados",
        prerequisites: ["Lógica de programação básica"],
        objectives: ["Manipular arquivos estruturados (CSV/JSON) e coleções com validação"],
        deliverables: ["Script Python de normalização e validação de dataset sintético"],
        evaluationCriteria: ["Trata valores ausentes e tipos inválidos sem falha silenciosa"],
        estimatedHours: 6,
        exerciseKind: "PYTHON",
        keywords: ["python", "schema", "validation", "transform", "idempotency"],
      },
      {
        title: "SQL, Modelagem Relacional e Indexação",
        prerequisites: ["Fundamentos de Python para Dados"],
        objectives: ["Projetar tabelas normalizadas, chaves estrangeiras, agregações e índices"],
        deliverables: ["Esquema SQL com consultas analíticas e plano de índices"],
        evaluationCriteria: ["Consultas corretas usando JOIN, GROUP BY e filtros indexados"],
        estimatedHours: 8,
        exerciseKind: "SQL",
        keywords: ["sql", "join", "index", "normalization", "transaction"],
      },
      {
        title: "Pipelines ETL/ELT, Orquestração e Observabilidade",
        prerequisites: ["SQL, Modelagem Relacional e Indexação"],
        objectives: [
          "Construir ingestão incremental, deduplicação por hash e recuperação pós-falha",
        ],
        deliverables: ["Pipeline incremental com controle de versão e relatório de qualidade"],
        evaluationCriteria: ["Reexecução idempotente sem duplicação de registros"],
        estimatedHours: 10,
        exerciseKind: "PRACTICAL_PROJECT",
        keywords: ["etl", "incremental", "deduplication", "dag", "recovery"],
      },
    ],
  },
  {
    pattern: /\b(sql|banco de dados|sqlite|postgres|relational)\b/i,
    modules: [
      {
        title: "Fundamentos de Consultas e Filtragem SQL",
        prerequisites: ["Noções de tabelas e tipos de dados"],
        objectives: ["Dominar SELECT, WHERE, ORDER BY, LIMIT e agregações"],
        deliverables: ["Conjunto de 5 consultas comentadas sobre esquema relacional"],
        evaluationCriteria: ["Resultados corretos e sem ambiguidade de colunas"],
        estimatedHours: 4,
        exerciseKind: "SQL",
        keywords: ["select", "where", "group by", "having", "order by"],
      },
      {
        title: "Modelagem, JOINs, Transações ACID e Índices",
        prerequisites: ["Fundamentos de Consultas e Filtragem SQL"],
        objectives: ["Aplicar integridade referencial, transações atômicas e análise de índices"],
        deliverables: ["Migração SQL com índices compostos e teste de rollback"],
        evaluationCriteria: ["Preserva consistência sob escrita concorrente"],
        estimatedHours: 6,
        exerciseKind: "SQL",
        keywords: ["join", "acid", "transaction", "index", "foreign key"],
      },
      {
        title: "Busca Textual (FTS5) e Otimização",
        prerequisites: ["Modelagem, JOINs, Transações ACID e Índices"],
        objectives: ["Implementar busca full-text local e avaliar planos de execução"],
        deliverables: ["Tabela virtual FTS5 sincronizada com consultas ranqueadas"],
        evaluationCriteria: ["Consultas rápidas sem full table scan desnecessário"],
        estimatedHours: 5,
        exerciseKind: "CASE_STUDY",
        keywords: ["fts5", "bm25", "explain", "index", "query plan"],
      },
    ],
  },
  {
    pattern: /\b(back-?end|arquitetura|multiagente|ia|ai|api|node|typescript|aws)\b/i,
    modules: [
      {
        title: "Fundamentos de Arquitetura Modular e Contratos",
        prerequisites: ["Programação orientada a tipos e módulos"],
        objectives: ["Separar domínio puro, persistência e adaptadores sem ciclos"],
        deliverables: ["Mapa de módulos com contratos tipados e validação de borda"],
        evaluationCriteria: ["Zero dependências circulares e contratos explícitos"],
        estimatedHours: 6,
        exerciseKind: "CONCEPTUAL",
        keywords: ["contracts", "decoupling", "validation", "boundary", "acyclic"],
      },
      {
        title: "Persistência, Concorrência e Segurança Fail-Closed",
        prerequisites: ["Fundamentos de Arquitetura Modular e Contratos"],
        objectives: [
          "Aplicar transações atômicas, locks/leases, redaction e controle de permissões",
        ],
        deliverables: ["Componente persistente com idempotência e política fail-closed"],
        evaluationCriteria: ["Resiste a reinicialização e bloqueia entradas não autorizadas"],
        estimatedHours: 8,
        exerciseKind: "CASE_STUDY",
        keywords: ["idempotency", "lease", "fail-closed", "redaction", "policy"],
      },
      {
        title: "Orquestração, Observabilidade e Projeto Integrador",
        prerequisites: ["Persistência, Concorrência e Segurança Fail-Closed"],
        objectives: ["Integrar agendamento, monitoramento de recursos e relatórios verificáveis"],
        deliverables: ["Fluxo ponta a ponta testado com evidências reais"],
        evaluationCriteria: ["Testes automatizados cobrindo fluxo principal e falhas"],
        estimatedHours: 10,
        exerciseKind: "PRACTICAL_PROJECT",
        keywords: ["orchestration", "observability", "testing", "recovery", "governance"],
      },
    ],
  },
];

function buildDefaultBlueprint(goal: LearningGoalRecord): CurriculumBlueprint["modules"] {
  const subject = goal.title;
  return [
    {
      title: `Fundamentos e Vocabulário Técnico — ${subject}`,
      prerequisites: ["Conhecimentos básicos de computação e leitura técnica"],
      objectives: [`Compreender conceitos centrais e pré-requisitos de ${subject}`],
      deliverables: ["Mapa conceitual baseado exclusivamente em fontes verificadas"],
      evaluationCriteria: ["Explica conceitos com clareza distinguindo fatos de inferências"],
      estimatedHours: 4,
      exerciseKind: "CONCEPTUAL",
      keywords: subject
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 3)
        .slice(0, 5),
    },
    {
      title: `Prática Guiada e Estudos de Caso — ${subject}`,
      prerequisites: [`Fundamentos e Vocabulário Técnico — ${subject}`],
      objectives: [`Aplicar os princípios de ${subject} em cenários reais controlados`],
      deliverables: ["Resolução comentada de exercícios práticos e revisão de trade-offs"],
      evaluationCriteria: ["Atinge >= 70% nos critérios objetivos de correção"],
      estimatedHours: 6,
      exerciseKind: "CASE_STUDY",
      keywords: ["practice", "architecture", "validation", "tradeoffs"],
    },
    {
      title: `Projeto Integrador e Consolidação — ${subject}`,
      prerequisites: [`Prática Guiada e Estudos de Caso — ${subject}`],
      objectives: [`Demonstrar autonomia prática em ${subject} com evidências auditáveis`],
      deliverables: ["Entrega técnica reproduzível e checklist de critérios de sucesso"],
      evaluationCriteria: ["Atende todos os critérios de sucesso definidos no objetivo"],
      estimatedHours: 8,
      exerciseKind: "PRACTICAL_PROJECT",
      keywords: ["project", "verification", "evidence", "implementation"],
    },
  ];
}

export interface LearningIntelligenceOptions {
  learningRepository: SqliteLearningRepository;
  knowledgeRepository: SqliteKnowledgeRepository;
  eventBus?: SynapseEventBus;
}

export class LearningIntelligenceEngine {
  constructor(private readonly options: LearningIntelligenceOptions) {}

  public createGoal(input: CreateLearningGoalInput): LearningGoalRecord {
    const parsed = CreateLearningGoalSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid learning goal", {
        details: { issues: parsed.error.issues },
      });
    }
    const d = parsed.data;
    const now = new Date().toISOString();
    const goal: LearningGoalRecord = {
      id: crypto.randomUUID(),
      title: d.title,
      description: d.description,
      currentLevel: d.currentLevel,
      targetLevel: d.targetLevel,
      deadline: d.deadline ?? null,
      weeklyHours: d.weeklyHours,
      priority: d.priority,
      successCriteria:
        d.successCriteria.length > 0
          ? d.successCriteria
          : [`Demonstrar competência prática avaliada em ${d.title} no nível ${d.targetLevel}`],
      topicIds: d.topicIds,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    };
    const saved = this.options.learningRepository.saveGoal(goal);
    this.options.eventBus?.emit("learning:updated", saved);
    return saved;
  }

  public getGoalOrThrow(id: string): LearningGoalRecord {
    const found = this.options.learningRepository.findGoalById(id);
    if (!found) {
      throw new LearningError(`Learning goal '${id}' not found`);
    }
    return found;
  }

  public listGoals(status?: LearningGoalRecord["status"]): LearningGoalRecord[] {
    return this.options.learningRepository.listGoals(status);
  }

  /**
   * Generates a progressive StudyPlan grounded ONLY in real KnowledgeItems persisted in the store
   * (never fabricating fictitious courses or books) with explicit duration estimate disclaimers.
   */
  public generateStudyPlan(goalId: string): StudyPlanRecord {
    const goal = this.getGoalOrThrow(goalId);
    const existing = this.options.learningRepository.getLatestPlanByGoal(goal.id);
    const now = new Date().toISOString();

    const matchedBlueprint = DOMAIN_BLUEPRINTS.find((bp) =>
      bp.pattern.test(`${goal.title} ${goal.description}`),
    );
    const templateModules = matchedBlueprint?.modules ?? buildDefaultBlueprint(goal);

    // Retrieve ONLY real persisted KnowledgeItems relevant to the goal
    const realKnowledge = this.findMatchingKnowledge(goal);
    const planId = existing?.id ?? crypto.randomUUID();

    const modules: StudyModuleRecord[] = templateModules.map((tmpl, idx) => {
      const linked = realKnowledge
        .filter((k) => {
          const text =
            `${k.title} ${k.extraction.concepts.join(" ")} ${k.extraction.technologies.join(" ")}`.toLowerCase();
          return tmpl.keywords.some((kw) => text.includes(kw.toLowerCase())) || idx === 0;
        })
        .slice(0, 4)
        .map((k) => k.id);

      return {
        id: existing?.modules[idx]?.id ?? crypto.randomUUID(),
        planId,
        sequence: idx + 1,
        title: tmpl.title,
        objectives: tmpl.objectives,
        prerequisites: tmpl.prerequisites,
        estimatedHours: tmpl.estimatedHours,
        isEstimate: true,
        deliverables: tmpl.deliverables,
        evaluationCriteria: tmpl.evaluationCriteria,
        knowledgeItemIds: linked,
        status: existing?.modules[idx]?.status ?? "NOT_STARTED",
      };
    });

    const totalEstimatedHours = modules.reduce((acc, m) => acc + m.estimatedHours, 0);
    const plan: StudyPlanRecord = {
      id: planId,
      goalId: goal.id,
      version: existing ? existing.version + 1 : 1,
      title: `Trilha Progressiva: ${goal.title}`,
      summary: `Trilha estruturada de ${goal.currentLevel} para ${goal.targetLevel} (${modules.length} módulos, ${realKnowledge.length} material(is) real(is) vinculado(s) da Knowledge Library).`,
      totalEstimatedHours,
      estimateDisclaimer:
        "Todas as cargas horárias são estimativas referenciais sujeitas ao ritmo real e evidências de avaliação do estudante.",
      modules,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const saved = this.options.learningRepository.savePlan(plan);

    // Register identified concepts from linked knowledge as IDENTIFIED (NEVER DEMONSTRATED!)
    for (const item of realKnowledge.slice(0, 6)) {
      const concept = item.extraction.mainSubject || item.title.slice(0, 60);
      this.recordProgress({
        goalId: goal.id,
        moduleId: modules[0]?.id ?? null,
        knowledgeItemId: item.id,
        concept,
        status: "IDENTIFIED",
        evidence: `Conteúdo identificado via Knowledge Store: '${item.title}' (${item.canonicalUrl}). Não implica domínio demonstrado.`,
      });
    }

    this.options.eventBus?.emit("learning:updated", goal);
    return saved;
  }

  public getLatestPlan(goalId: string): StudyPlanRecord | null {
    return this.options.learningRepository.getLatestPlanByGoal(goalId);
  }

  /**
   * Integrates newly ingested KnowledgeItems into an active goal's study plan and prepares exercises.
   */
  public syncKnowledgeAndExercises(
    goalId: string,
    newItems: KnowledgeItemRecord[],
  ): { plan: StudyPlanRecord; exercisesCreated: StudyExerciseRecord[] } {
    const plan = this.getLatestPlan(goalId) ?? this.generateStudyPlan(goalId);
    let planUpdated = false;

    for (const item of newItems) {
      const targetMod = plan.modules[0];
      if (targetMod && !targetMod.knowledgeItemIds.includes(item.id)) {
        targetMod.knowledgeItemIds.push(item.id);
        planUpdated = true;
      }
      this.recordProgress({
        goalId,
        moduleId: targetMod?.id ?? null,
        knowledgeItemId: item.id,
        concept: item.extraction.mainSubject || item.title.slice(0, 60),
        status: "IDENTIFIED",
        evidence: `Material descoberto e analisado (${item.contentAccessMode}): ${item.title} (${item.canonicalUrl}).`,
      });
    }

    const totalLinked = new Set(plan.modules.flatMap((m) => m.knowledgeItemIds)).size;
    const goal = this.getGoalOrThrow(goalId);
    const updatedPlan = planUpdated
      ? this.options.learningRepository.savePlan({
          ...plan,
          version: plan.version + 1,
          summary: `Trilha estruturada de ${goal.currentLevel} para ${goal.targetLevel} (${plan.modules.length} módulos, ${totalLinked} material(is) real(is) vinculado(s) da Knowledge Library).`,
          updatedAt: new Date().toISOString(),
        })
      : plan;

    const existingExercises = this.options.learningRepository.listExercises({ goalId });
    const exercisesCreated: StudyExerciseRecord[] = [];
    if (existingExercises.length === 0 || newItems.length > 0) {
      const firstMod = updatedPlan.modules[0];
      if (firstMod) {
        const anchorItem = newItems[0] ?? null;
        const alreadyHasForAnchor = anchorItem
          ? existingExercises.some((e) => e.knowledgeItemId === anchorItem.id)
          : existingExercises.length > 0;
        if (!alreadyHasForAnchor) {
          exercisesCreated.push(this.generateExerciseForModule(goalId, firstMod.id, anchorItem));
        }
      }
    }

    return { plan: updatedPlan, exercisesCreated };
  }

  public generateExerciseForModule(
    goalId: string,
    moduleId: string,
    anchorItem?: KnowledgeItemRecord | null,
    overrideKind?: ExerciseKind,
  ): StudyExerciseRecord {
    const goal = this.getGoalOrThrow(goalId);
    const plan = this.getLatestPlan(goalId);
    const mod = plan?.modules.find((m) => m.id === moduleId);
    if (!mod) {
      throw new LearningError(`Module '${moduleId}' not found in study plan for goal '${goalId}'`);
    }

    const item =
      anchorItem ??
      (mod.knowledgeItemIds[0]
        ? this.options.knowledgeRepository.findById(mod.knowledgeItemIds[0])
        : null);

    const kind: ExerciseKind =
      overrideKind ??
      (/\bsql\b/i.test(`${goal.title} ${mod.title}`)
        ? "SQL"
        : /\bpython\b/i.test(`${goal.title} ${mod.title}`)
          ? "PYTHON"
          : "CONCEPTUAL");

    const baseKeywords = [
      ...(item?.extraction.technologies.slice(0, 3) ?? []),
      ...(item?.extraction.concepts.slice(0, 3) ?? []),
    ]
      .map((k) => k.toLowerCase())
      .filter((k) => k.length >= 2);

    const expectedKeywords = [
      ...new Set(
        baseKeywords.length >= 2
          ? baseKeywords
          : [
              ...mod.title
                .toLowerCase()
                .split(/\s+/)
                .filter((w) => w.length >= 4)
                .slice(0, 3),
              "validation",
            ],
      ),
    ].slice(0, 5);

    const sourceRef = item
      ? ` com base na referência verificada "${item.title}" (${item.canonicalUrl})`
      : "";
    const prompt =
      kind === "SQL"
        ? `[SQL — ${mod.title}] Escreva uma consulta ou modelagem explicando o uso de ${expectedKeywords.join(", ")}${sourceRef}. Inclua justificativa de integridade e desempenho.`
        : kind === "PYTHON"
          ? `[Python — ${mod.title}] Proponha uma solução em Python abordando ${expectedKeywords.join(", ")}${sourceRef}, explicando tratamento de erros e validação.`
          : `[${kind} — ${mod.title}] Explique objetivamente como ${expectedKeywords.join(", ")} se aplicam ao objetivo "${goal.title}"${sourceRef}, citando um exemplo prático e uma limitação.`;

    const exercise: StudyExerciseRecord = {
      id: crypto.randomUUID(),
      goalId,
      moduleId,
      knowledgeItemId: item?.id ?? null,
      kind,
      difficulty: goal.currentLevel === "BEGINNER" ? "EASY" : "MEDIUM",
      prompt,
      expectedKeywords,
      rubric: [
        `Aborda os conceitos essenciais esperados: ${expectedKeywords.join(", ")}`,
        "Apresenta raciocínio estruturado e aplicação prática coerente",
        "Diferencia fatos verificados de suposições/limitações",
      ],
      referenceSolution: `Uma resposta completa para "${mod.title}" deve cobrir explicitamente: ${expectedKeywords.join(", ")}, demonstrando como aplicá-los no entregável "${mod.deliverables[0] ?? mod.title}" e observando o critério "${mod.evaluationCriteria[0] ?? "clareza técnica"}".`,
      status: "PENDING",
      createdAt: new Date().toISOString(),
    };

    return this.options.learningRepository.saveExercise(exercise);
  }

  public listExercises(filter?: { goalId?: string; moduleId?: string }): StudyExerciseRecord[] {
    return this.options.learningRepository.listExercises(filter);
  }

  /**
   * Evaluates a learner's exercise submission, records evidence-based progress, and
   * automatically triggers an Adaptive Learning plan revision when score < 70.
   */
  public submitExerciseAnswer(
    exerciseId: string,
    rawAnswer: string,
  ): {
    submission: ExerciseSubmissionRecord;
    exercise: StudyExerciseRecord;
    adaptation: LearningAdaptationRecord | null;
  } {
    const parsed = SubmitExerciseAnswerSchema.safeParse({ answer: rawAnswer });
    if (!parsed.success) {
      throw new ValidationError("Exercise answer must be non-empty text");
    }
    const exercise = this.options.learningRepository.findExerciseById(exerciseId);
    if (!exercise) {
      throw new LearningError(`Exercise '${exerciseId}' not found`);
    }

    const answerLower = parsed.data.answer.toLowerCase();
    const matched: string[] = [];
    const missing: string[] = [];
    for (const kw of exercise.expectedKeywords) {
      if (answerLower.includes(kw.toLowerCase())) {
        matched.push(kw);
      } else {
        missing.push(kw);
      }
    }

    const keywordRatio =
      exercise.expectedKeywords.length > 0 ? matched.length / exercise.expectedKeywords.length : 1;
    const depthBonus =
      parsed.data.answer.trim().length >= 80 ? 20 : parsed.data.answer.trim().length >= 35 ? 10 : 0;
    const score = Math.min(100, Math.round(keywordRatio * 80 + depthBonus));
    const passed = score >= 70;

    const feedback = passed
      ? `Aprovado (${score}/100). Conceitos demonstrados: ${matched.join(", ") || "critérios atendidos"}.`
      : `Revisão recomendada (${score}/100). Faltaram conceitos-chave: ${missing.join(", ")}. Consulte o gabarito de referência e o exercício de reforço gerado.`;

    const submission = this.options.learningRepository.saveSubmission({
      id: crypto.randomUUID(),
      exerciseId: exercise.id,
      answer: parsed.data.answer,
      score,
      passed,
      feedback,
      missingConcepts: missing,
      submittedAt: new Date().toISOString(),
    });

    const updatedExercise = this.options.learningRepository.saveExercise({
      ...exercise,
      status: passed ? "PASSED" : "NEEDS_REVIEW",
    });

    // Evidence-based progress tracking (only DEMONSTRATED when strongly passed!)
    const nextCompetency: CompetencyStatus =
      score >= 85 ? "DEMONSTRATED" : passed ? "EVALUATED" : "EXERCISE_COMPLETED";
    this.recordProgress({
      goalId: exercise.goalId,
      moduleId: exercise.moduleId,
      knowledgeItemId: exercise.knowledgeItemId,
      concept: exercise.expectedKeywords[0] ?? `module:${exercise.moduleId.slice(0, 8)}`,
      status: nextCompetency,
      evidence: `Avaliação do exercício ${exercise.id.slice(0, 8)}: nota ${score}/100 (${passed ? "aprovado" : "precisa revisão"}).`,
    });

    let adaptation: LearningAdaptationRecord | null = null;
    if (!passed) {
      adaptation = this.applyAdaptiveRevision(exercise, submission);
    }

    const goal = this.options.learningRepository.findGoalById(exercise.goalId);
    if (goal) {
      this.options.eventBus?.emit("learning:updated", goal);
    }

    return { submission, exercise: updatedExercise, adaptation };
  }

  private applyAdaptiveRevision(
    exercise: StudyExerciseRecord,
    submission: ExerciseSubmissionRecord,
  ): LearningAdaptationRecord | null {
    const plan = this.getLatestPlan(exercise.goalId);
    if (!plan) return null;

    const targetMod = plan.modules.find((m) => m.id === exercise.moduleId);
    if (targetMod) {
      targetMod.status = "NEEDS_REVIEW";
      this.options.learningRepository.savePlan({
        ...plan,
        version: plan.version + 1,
        updatedAt: new Date().toISOString(),
      });
    }

    // Insert a targeted reinforcement REVIEW exercise focused on the missing concepts
    const reviewExercise = this.options.learningRepository.saveExercise({
      id: crypto.randomUUID(),
      goalId: exercise.goalId,
      moduleId: exercise.moduleId,
      knowledgeItemId: exercise.knowledgeItemId,
      kind: "REVIEW",
      difficulty: "EASY",
      prompt: `[Revisão Adaptativa] Reforce os conceitos que ficaram pendentes na avaliação anterior (${submission.score}/100): ${submission.missingConcepts.join(", ")}. Descreva cada conceito com um exemplo curto.`,
      expectedKeywords:
        submission.missingConcepts.length > 0
          ? submission.missingConcepts
          : exercise.expectedKeywords,
      rubric: [
        "Define corretamente cada conceito pendente",
        "Apresenta pelo menos um exemplo concreto",
      ],
      referenceSolution: exercise.referenceSolution,
      status: "PENDING",
      createdAt: new Date().toISOString(),
    });

    return this.options.learningRepository.recordAdaptation({
      id: crypto.randomUUID(),
      goalId: exercise.goalId,
      planId: plan.id,
      triggerExerciseId: exercise.id,
      action: "ADD_REVIEW",
      reason: `Pontuação ${submission.score}/100 abaixo do limiar de 70; lacunas identificadas em: ${submission.missingConcepts.join(", ") || "profundidade técnica"}.`,
      changesSummary: `Módulo marcado como NEEDS_REVIEW e exercício de reforço ${reviewExercise.id.slice(0, 8)} inserido.`,
      createdAt: new Date().toISOString(),
    });
  }

  public recordProgress(params: {
    goalId: string;
    moduleId?: string | null;
    knowledgeItemId?: string | null;
    concept: string;
    status: CompetencyStatus;
    evidence: string;
  }): LearningProgressRecord {
    return this.options.learningRepository.upsertProgress({
      id: crypto.randomUUID(),
      goalId: params.goalId,
      moduleId: params.moduleId ?? null,
      knowledgeItemId: params.knowledgeItemId ?? null,
      concept: params.concept,
      status: params.status,
      evidence: params.evidence,
      updatedAt: new Date().toISOString(),
    });
  }

  public listProgress(goalId: string): LearningProgressRecord[] {
    return this.options.learningRepository.listProgress(goalId);
  }

  public listAdaptations(goalId?: string): LearningAdaptationRecord[] {
    return this.options.learningRepository.listAdaptations(goalId);
  }

  private findMatchingKnowledge(goal: LearningGoalRecord): KnowledgeItemRecord[] {
    const all = this.options.knowledgeRepository.listItems({ limit: 80 });
    const terms = `${goal.title} ${goal.description}`
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3);

    return all.filter((item) => {
      if (goal.topicIds.some((tid) => item.topicIds.includes(tid))) return true;
      const hay =
        `${item.title} ${item.extraction.mainSubject} ${item.extraction.technologies.join(" ")} ${item.extraction.concepts.join(" ")}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    });
  }
}
