import crypto from "node:crypto";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  BriefingEntry,
  DailyBriefingRecord,
  DailyBriefingSections,
} from "../../kernel/stage4-types.js";
import type {
  SqliteBriefingRepository,
  SqliteComputerUseRepository,
  SqliteIntelligenceRepository,
  SqliteKnowledgeRepository,
  SqliteLearningRepository,
  SqliteMediaRepository,
  SqliteResearchRepository,
  SqliteSchedulerRepository,
  SqliteSemanticRepository,
} from "../../storage/index.js";
import type { ProviderManager } from "../agent-gateway/index.js";
import type { ApprovalCenter, WorkEngine } from "../work-engine/index.js";
import type { NotificationCenter } from "./notification-center.js";

export interface DailyBriefingServiceOptions {
  briefingRepository: SqliteBriefingRepository;
  researchRepository: SqliteResearchRepository;
  knowledgeRepository: SqliteKnowledgeRepository;
  learningRepository: SqliteLearningRepository;
  schedulerRepository: SqliteSchedulerRepository;
  workEngine: WorkEngine;
  approvalCenter: ApprovalCenter;
  providerManager: ProviderManager;
  mediaRepository?: SqliteMediaRepository;
  semanticRepository?: SqliteSemanticRepository;
  computerUseRepository?: SqliteComputerUseRepository;
  intelligenceRepository?: SqliteIntelligenceRepository;
  notificationCenter?: NotificationCenter;
  eventBus?: SynapseEventBus;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatEntryMd(e: BriefingEntry): string {
  const link = e.sourceUrl ? ` ([fonte](${e.sourceUrl}))` : "";
  const ref = e.entityId ? ` \`${e.entityType ?? "id"}:${e.entityId.slice(0, 8)}\`` : "";
  return `- **${e.title}**${ref}${link} — ${e.detail}`;
}

export function renderBriefingMarkdown(
  title: string,
  periodStart: string,
  periodEnd: string,
  sections: DailyBriefingSections,
  warnings: string[],
): string {
  const lines: string[] = [
    `# ${title}`,
    "",
    `> Período analisado: \`${periodStart}\` → \`${periodEnd}\``,
    "",
  ];

  const renderSection = (heading: string, entries: BriefingEntry[], emptyMsg: string) => {
    lines.push(`## ${heading}`);
    if (entries.length === 0) {
      lines.push(`- _${emptyMsg}_`);
    } else {
      for (const e of entries) {
        lines.push(formatEntryMd(e));
      }
    }
    lines.push("");
  };

  renderSection("Descobertas", sections.discoveries, "Nenhum novo material descoberto no período.");
  renderSection(
    "Conhecimento",
    sections.knowledge,
    "Nenhum item de conhecimento atualizado no período.",
  );
  renderSection(
    "Estudos",
    sections.studies,
    "Nenhuma atualização de trilha ou exercício no período.",
  );
  renderSection("Projetos", sections.projects, "Nenhum trabalho concluído ou alterado no período.");
  renderSection(
    "Oportunidades",
    sections.opportunities,
    "Nenhuma oportunidade destacada com evidência verificada no período.",
  );
  renderSection(
    "Atenção Necessária",
    sections.attentionNeeded,
    "Nenhuma pendência crítica, bloqueio ou aprovação aguardando.",
  );

  lines.push("## Próximos Passos");
  if (sections.nextSteps.length === 0) {
    lines.push("- _Nenhuma ação recomendada no momento._");
  } else {
    for (const step of sections.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  if (warnings.length > 0) {
    lines.push("", "## Avisos de Coleta");
    for (const w of warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join("\n");
}

export class DailyBriefingService {
  constructor(private readonly options: DailyBriefingServiceOptions) {}

  public generate(params?: {
    periodStart?: string;
    periodEnd?: string;
    notify?: boolean;
  }): DailyBriefingRecord {
    const now = new Date();
    const periodEnd = params?.periodEnd ?? now.toISOString();
    const periodStart =
      params?.periodStart ?? new Date(now.getTime() - 24 * 3_600_000).toISOString();

    const warnings: string[] = [];

    const discovered = this.options.researchRepository.listDiscovered({
      since: periodStart,
      limit: 40,
    });
    const knowledgeItems = this.options.knowledgeRepository.listItems({
      since: periodStart,
      limit: 40,
    });
    const sources = this.options.researchRepository.listSources();
    const goals = this.options.learningRepository.listGoals("ACTIVE");
    const adaptations = this.options.learningRepository.listAdaptations();
    const works = this.options.workEngine.listWorks({ limit: 50 });
    const pendingApprovals = this.options.approvalCenter.listPending();
    const failedRuns = this.options.schedulerRepository.listRuns({ status: "FAILED", limit: 10 });
    const providers = this.options.providerManager.listProviders();

    const discoveries: BriefingEntry[] = discovered.slice(0, 12).map((d) => ({
      title: d.title,
      detail: `Relevância ${d.relevanceScore}/100 · acesso: ${d.contentAccessMode}`,
      sourceUrl: d.canonicalUrl,
      entityId: d.id,
      entityType: "source",
    }));

    const knowledge: BriefingEntry[] = knowledgeItems.slice(0, 12).map((k) => ({
      title: `${k.title} (v${k.version})`,
      detail: `${k.extraction.summary.slice(0, 220)} [conceitos: ${k.extraction.concepts.slice(0, 4).join(", ")}]`,
      sourceUrl: k.canonicalUrl,
      entityId: k.id,
      entityType: "knowledge",
    }));

    const studies: BriefingEntry[] = [];
    for (const g of goals.slice(0, 8)) {
      const plan = this.options.learningRepository.getLatestPlanByGoal(g.id);
      const exs = this.options.learningRepository.listExercises({ goalId: g.id });
      const pendingEx = exs.filter(
        (e) => e.status === "PENDING" || e.status === "NEEDS_REVIEW",
      ).length;
      studies.push({
        title: g.title,
        detail: plan
          ? `Trilha v${plan.version} (${plan.modules.length} módulos) · ${pendingEx} exercício(s) pendente(s) de realização`
          : "Objetivo registrado aguardando geração de trilha.",
        entityId: g.id,
        entityType: "goal",
      });
    }
    for (const ad of adaptations.filter((a) => a.createdAt >= periodStart).slice(0, 5)) {
      studies.push({
        title: `Revisão adaptativa (${ad.action})`,
        detail: `${ad.reason} — ${ad.changesSummary}`,
        entityId: ad.goalId,
        entityType: "goal",
      });
    }

    const recentWorks = works.filter((w) => w.updatedAt >= periodStart);
    const projects: BriefingEntry[] = recentWorks.slice(0, 10).map((w) => ({
      title: `${w.title} [${w.status}]`,
      detail: w.report?.summary ?? w.objective,
      entityId: w.id,
      entityType: "work",
    }));

    // Stage 5: Transcribed videos / audiovisual media processed in period
    const mediaAssets = this.options.mediaRepository?.list({ since: periodStart, limit: 15 }) ?? [];
    for (const m of mediaAssets) {
      knowledge.push({
        title: `[Mídia ${m.accessMode}] ${m.title}`,
        detail: `${m.status} · ${m.segments.length} segmento(s) com timestamps${m.language ? ` · idioma=${m.language}` : ""}${m.analysis ? ` — ${m.analysis.executiveSummary.slice(0, 180)}` : ""}`,
        sourceUrl: m.sourceUrl ?? undefined,
        entityId: m.id,
        entityType: "knowledge",
      });
    }

    // Stage 5: Semantic vector index summary
    const semanticEmbeddings = this.options.semanticRepository?.listEmbeddings() ?? [];
    const indexedVectors = semanticEmbeddings.filter((e) => e.status === "INDEXED").length;
    if (indexedVectors > 0) {
      const firstModel = semanticEmbeddings[0]?.model ?? "local";
      knowledge.push({
        title: `Índice Semântico Híbrido (${indexedVectors} vetor(es))`,
        detail: `Embeddings locais ativos (${firstModel}) combinados com SQLite FTS5.`,
        entityType: "knowledge",
      });
    }

    // Stage 5: Computer Use actions — strictly separate EXECUTED vs PENDING_APPROVAL proposals
    const cuActions =
      this.options.computerUseRepository?.listActions({ since: periodStart, limit: 20 }) ?? [];
    const executedCu = cuActions.filter((a) => a.status === "COMPLETED");
    const pendingCu = cuActions.filter((a) => a.status === "PENDING_APPROVAL");
    for (const act of executedCu.slice(0, 6)) {
      projects.push({
        title: `[Browser/Desktop EXECUTADO] ${act.actionType}`,
        detail: `Alvo: ${act.target} · verificação: ${act.verification?.passed ? "APROVADA" : "N/A"}${act.promptInjection.detected ? " · ALERTA prompt-injection isolado" : ""}`,
        entityId: act.id,
        entityType: "work",
      });
    }

    // Stage 5: Long-term goals progress
    const ltGoals = this.options.intelligenceRepository?.listLongTermGoals("ACTIVE") ?? [];
    for (const lg of ltGoals.slice(0, 5)) {
      studies.push({
        title: `[Objetivo de Longo Prazo] ${lg.title}`,
        detail: `Progresso verificado: ${lg.progressPercent}% (${lg.milestones.filter((m) => m.completed).length}/${lg.milestones.length} marcos concluídos).`,
        entityId: lg.id,
        entityType: "goal",
      });
    }

    const opportunities: BriefingEntry[] = knowledgeItems
      .filter((k) => k.relevanceScore >= 60 && k.extraction.practicalApplications.length > 0)
      .slice(0, 6)
      .map((k) => ({
        title: k.title,
        detail: k.extraction.practicalApplications[0] ?? k.extraction.summary,
        sourceUrl: k.canonicalUrl,
        entityId: k.id,
        entityType: "knowledge",
      }));

    const attentionNeeded: BriefingEntry[] = [];
    for (const ap of pendingApprovals) {
      attentionNeeded.push({
        title: `Aprovação pendente: ${ap.operation}`,
        detail: `${ap.reason} (impacto: ${ap.expectedImpact})`,
        entityId: ap.id,
        entityType: "approval",
      });
    }
    for (const pcu of pendingCu.slice(0, 6)) {
      attentionNeeded.push({
        title: `[Proposta NÃO executada] ${pcu.actionType} (${pcu.riskLevel})`,
        detail: `Alvo: ${pcu.target} — aguardando aprovação humana explícita (${pcu.error ?? "política Computer Use"}).`,
        entityId: pcu.id,
        entityType: "approval",
      });
    }
    for (const w of works
      .filter((x) => x.status === "BLOCKED" || x.status === "FAILED")
      .slice(0, 6)) {
      attentionNeeded.push({
        title: `Trabalho ${w.status}: ${w.title}`,
        detail: w.report?.summary ?? "Requer reconciliação ou revisão humana.",
        entityId: w.id,
        entityType: "work",
      });
    }
    for (const src of sources.filter((s) => s.status === "ERROR")) {
      const lastErr = src.errorHistory.at(-1)?.message ?? "Erro na última consulta";
      attentionNeeded.push({
        title: `Fonte com erro: ${src.name}`,
        detail: lastErr,
        sourceUrl: src.url,
        entityId: src.id,
        entityType: "source",
      });
      warnings.push(`Fonte '${src.name}' apresentou falha parcial: ${lastErr}`);
    }
    for (const fr of failedRuns.filter((r) => r.startedAt >= periodStart).slice(0, 5)) {
      attentionNeeded.push({
        title: `Execução agendada falhou (${fr.scheduleId.slice(0, 8)})`,
        detail: fr.error ?? "Erro não detalhado",
        entityId: fr.scheduleId,
        entityType: "schedule",
      });
    }
    for (const p of providers.filter((pr) => pr.enabled && pr.lastHealth?.available === false)) {
      warnings.push(
        `Provedor '${p.displayName}' indisponível: ${p.lastHealth?.error ?? "offline"}`,
      );
    }

    const nextSteps: string[] = [];
    if (pendingApprovals.length > 0) {
      nextSteps.push(
        `Revisar ${pendingApprovals.length} aprovação(ões) humana(s) pendente(s) em Activity & Audit.`,
      );
    }
    if (knowledge.length > 0) {
      nextSteps.push(
        `Revisar ${knowledge.length} novo(s) item(ns) na Knowledge Library e responder exercícios pendentes no Learning Center.`,
      );
    }
    if (discoveries.length === 0 && knowledge.length === 0 && recentWorks.length === 0) {
      nextSteps.push(
        "Nenhuma nova atividade registrada no período; verifique se há fontes ativas no Research Hub ou agendamentos no Autonomy Center.",
      );
    }

    const sections: DailyBriefingSections = {
      discoveries,
      knowledge,
      studies,
      projects,
      opportunities,
      attentionNeeded,
      nextSteps,
    };

    const dateLabel = now.toISOString().slice(0, 10);
    const title = `SYNAPSE — DAILY BRIEFING (${dateLabel})`;
    const markdown = renderBriefingMarkdown(title, periodStart, periodEnd, sections, warnings);

    const record: DailyBriefingRecord = {
      id: crypto.randomUUID(),
      periodStart,
      periodEnd,
      title,
      sections,
      markdown,
      warnings,
      createdAt: now.toISOString(),
    };

    const saved = this.options.briefingRepository.save(record);
    this.options.eventBus?.emit("briefing:created", saved);

    if (params?.notify !== false) {
      this.options.notificationCenter?.notify({
        kind: "DAILY_BRIEFING",
        priority: attentionNeeded.length > 0 ? "HIGH" : "MEDIUM",
        title,
        message: `${discoveries.length} descoberta(s), ${knowledge.length} item(ns) de conhecimento, ${studies.length} atualização(ões) de estudo e ${attentionNeeded.length} alerta(s).`,
        entityType: "briefing",
        entityId: saved.id,
      });
    }

    return saved;
  }

  public getLatest(): DailyBriefingRecord | null {
    return this.options.briefingRepository.getLatest();
  }

  public findById(id: string): DailyBriefingRecord | null {
    return this.options.briefingRepository.findById(id);
  }

  public list(filter?: {
    since?: string;
    until?: string;
    q?: string;
    limit?: number;
  }): DailyBriefingRecord[] {
    return this.options.briefingRepository.list(filter);
  }

  public comparePeriods(
    idA: string,
    idB: string,
  ): {
    briefingA: DailyBriefingRecord;
    briefingB: DailyBriefingRecord;
    deltas: {
      discoveries: number;
      knowledge: number;
      studies: number;
      projects: number;
      attentionNeeded: number;
    };
  } {
    const a = this.options.briefingRepository.findById(idA);
    const b = this.options.briefingRepository.findById(idB);
    if (!a || !b) {
      throw new Error("Both briefing IDs must exist to compare periods");
    }
    return {
      briefingA: a,
      briefingB: b,
      deltas: {
        discoveries: b.sections.discoveries.length - a.sections.discoveries.length,
        knowledge: b.sections.knowledge.length - a.sections.knowledge.length,
        studies: b.sections.studies.length - a.sections.studies.length,
        projects: b.sections.projects.length - a.sections.projects.length,
        attentionNeeded: b.sections.attentionNeeded.length - a.sections.attentionNeeded.length,
      },
    };
  }

  public exportHtml(id: string): string {
    const b = this.options.briefingRepository.findById(id);
    if (!b) {
      throw new Error(`Briefing '${id}' not found`);
    }
    return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(b.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 860px; margin: 32px auto; padding: 0 20px; color: #0f172a; line-height: 1.6; }
    h1 { border-bottom: 2px solid #4f46e5; padding-bottom: 8px; }
    pre { white-space: pre-wrap; background: #f8fafc; padding: 18px; border-radius: 8px; border: 1px solid #cbd5e1; font-family: ui-monospace, monospace; font-size: 13px; }
  </style>
</head>
<body>
  <h1>${escapeHtml(b.title)}</h1>
  <p><strong>Período:</strong> ${escapeHtml(b.periodStart)} → ${escapeHtml(b.periodEnd)}</p>
  <pre>${escapeHtml(b.markdown)}</pre>
</body>
</html>`;
  }
}
