import type {
  AutonomyMode,
  DailyBriefingRecord,
  KnowledgeItemRecord,
  StudyExerciseRecord,
} from "../../kernel/stage4-types.js";
import type { AutonomyGovernance } from "../autonomy/index.js";
import type { DailyBriefingService, NotificationCenter } from "../briefing/index.js";
import type { KnowledgePipeline } from "../knowledge-pipeline/index.js";
import type { LearningIntelligenceEngine } from "../learning-intelligence/index.js";
import type { PollSourceOutcome, ResearchEngine } from "../research-engine/index.js";

export interface KnowledgeRadarRunOptions {
  autonomyMode?: AutonomyMode;
  sourceIds?: string[];
  goalIds?: string[];
  generateBriefing?: boolean;
  forceAll?: boolean;
  signal?: AbortSignal;
}

export interface KnowledgeRadarRunReport {
  startedAt: string;
  completedAt: string;
  autonomyMode: AutonomyMode;
  sourcesPolled: number;
  pollOutcomes: PollSourceOutcome[];
  discoveredCount: number;
  knowledgeCreated: number;
  knowledgeUpdated: number;
  ingestedItems: KnowledgeItemRecord[];
  goalsUpdated: number;
  exercisesCreated: StudyExerciseRecord[];
  briefing: DailyBriefingRecord | null;
  warnings: string[];
}

export interface AutonomousKnowledgeRadarOptions {
  autonomyGovernance: AutonomyGovernance;
  researchEngine: ResearchEngine;
  knowledgePipeline: KnowledgePipeline;
  learningEngine: LearningIntelligenceEngine;
  briefingService: DailyBriefingService;
  notificationCenter: NotificationCenter;
}

/**
 * End-to-end Stage 4 Autonomous Knowledge Radar orchestrator:
 * Sources -> Discovery -> Transcript/Doc Analysis -> Knowledge Store (FTS5) ->
 * Study Plan & Exercise Sync -> Daily Briefing -> Notification Center.
 * Operates strictly within AutonomyGovernance (default OBSERVE — zero external mutations).
 */
export class AutonomousKnowledgeRadar {
  constructor(private readonly options: AutonomousKnowledgeRadarOptions) {}

  public async runCycle(opts?: KnowledgeRadarRunOptions): Promise<KnowledgeRadarRunReport> {
    const startedAt = new Date().toISOString();
    const mode: AutonomyMode = opts?.autonomyMode ?? "OBSERVE";
    this.options.autonomyGovernance.assertAllowed(mode, "OBSERVE_RESEARCH");

    const pollOutcomes = await this.options.researchEngine.pollActiveSources({
      sourceIds: opts?.sourceIds,
      signal: opts?.signal,
      forceAll: opts?.forceAll,
    });

    const warnings: string[] = [];
    let discoveredCount = 0;
    for (const out of pollOutcomes) {
      discoveredCount += out.discovered.length;
      warnings.push(...out.warnings);
      if (out.error) {
        warnings.push(`Source '${out.source.name}' error: ${out.error}`);
      }
    }

    const ingestedResults = await this.options.knowledgePipeline.ingestPendingDiscoveries(50);
    const knowledgeCreated = ingestedResults.filter((r) => r.action === "created").length;
    const knowledgeUpdated = ingestedResults.filter((r) => r.action === "updated").length;
    const ingestedItems = ingestedResults.map((r) => r.item);

    if (knowledgeCreated > 0) {
      const first = ingestedItems[0];
      this.options.notificationCenter.notify({
        kind: "NEW_MATERIAL",
        priority: "MEDIUM",
        title: `${knowledgeCreated} novo(s) material(is) analisado(s) no Knowledge Radar`,
        message: first
          ? `Destaque: ${first.title} (${first.contentAccessMode}).`
          : "Novos itens disponíveis na Knowledge Library.",
        entityType: "knowledge",
        entityId: first?.id ?? null,
        sourceUrl: first?.canonicalUrl ?? null,
      });
    }

    // Update active learning goals with newly discovered real knowledge & exercises
    const goals = opts?.goalIds?.length
      ? opts.goalIds.map((id) => this.options.learningEngine.getGoalOrThrow(id))
      : this.options.learningEngine.listGoals("ACTIVE");

    let goalsUpdated = 0;
    const exercisesCreated: StudyExerciseRecord[] = [];
    for (const goal of goals) {
      const matchingItems = ingestedItems.filter((item) => {
        if (goal.topicIds.length === 0) return true;
        if (goal.topicIds.some((tid) => item.topicIds.includes(tid))) return true;
        const text =
          `${item.title} ${item.extraction.concepts.join(" ")} ${item.extraction.technologies.join(" ")}`.toLowerCase();
        return goal.title
          .toLowerCase()
          .split(/\s+/)
          .some((w) => w.length >= 3 && text.includes(w));
      });
      const synced = this.options.learningEngine.syncKnowledgeAndExercises(goal.id, matchingItems);
      if (matchingItems.length > 0 || synced.exercisesCreated.length > 0) {
        goalsUpdated += 1;
        exercisesCreated.push(...synced.exercisesCreated);
      }
    }

    if (goalsUpdated > 0) {
      this.options.notificationCenter.notify({
        kind: "STUDY_PLAN_UPDATED",
        priority: "LOW",
        title: `${goalsUpdated} trilha(s) de estudo atualizada(s)`,
        message: `${exercisesCreated.length} novo(s) exercício(s) preparado(s) com base nos materiais analisados.`,
        entityType: "goal",
        entityId: goals[0]?.id ?? null,
      });
    }

    let briefing: DailyBriefingRecord | null = null;
    if (opts?.generateBriefing !== false) {
      briefing = this.options.briefingService.generate({ notify: true });
    }

    return {
      startedAt,
      completedAt: new Date().toISOString(),
      autonomyMode: mode,
      sourcesPolled: pollOutcomes.length,
      pollOutcomes,
      discoveredCount,
      knowledgeCreated,
      knowledgeUpdated,
      ingestedItems,
      goalsUpdated,
      exercisesCreated,
      briefing,
      warnings,
    };
  }
}
