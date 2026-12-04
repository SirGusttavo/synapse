import type { NaturalCommandAnalysis } from "../../kernel/stage3-types.js";
import type {
  AutonomyMode,
  DailyBriefingRecord,
  KnowledgeItemRecord,
  ScheduleRecord,
  StudyExerciseRecord,
} from "../../kernel/stage4-types.js";
import type { HybridSearchHit, MediaAssetRecord } from "../../kernel/stage5-types.js";
import type { AudiovisualPipeline } from "../audiovisual/index.js";
import type { AutonomyGovernance, PersistentScheduler } from "../autonomy/index.js";
import type { DailyBriefingService, NotificationCenter } from "../briefing/index.js";
import type { CommandAnalyzer } from "../command-analyzer/index.js";
import type { KnowledgePipeline } from "../knowledge-pipeline/index.js";
import type { LearningIntelligenceEngine } from "../learning-intelligence/index.js";
import type { PollSourceOutcome, ResearchEngine } from "../research-engine/index.js";
import type {
  HybridKnowledgeSearch,
  SqliteSemanticSearchAdapter,
} from "../semantic-knowledge/index.js";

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
  commandAnalyzer?: CommandAnalyzer;
  audiovisualPipeline?: AudiovisualPipeline;
  semanticAdapter?: SqliteSemanticSearchAdapter;
  hybridSearch?: HybridKnowledgeSearch;
  scheduler?: PersistentScheduler;
}

export interface KnowledgeExperienceInput {
  userObjective: string;
  projectId?: string;
  learningGoalTitle?: string;
  currentLevel?: "BEGINNER" | "INTERMEDIATE" | "ADVANCED";
  targetLevel?: "INTERMEDIATE" | "ADVANCED" | "EXPERT";
  sourceIds?: string[];
  authorizedTranscripts?: Array<{
    title: string;
    transcript: string;
    sourceUrl?: string;
    language?: string;
  }>;
  semanticQuery?: string;
  scheduleNextIntervalMinutes?: number;
  forceAll?: boolean;
  signal?: AbortSignal;
}

export interface KnowledgeExperienceReport {
  analysis: NaturalCommandAnalysis | null;
  radarReport: KnowledgeRadarRunReport;
  processedMedia: MediaAssetRecord[];
  semanticIndexedCount: number;
  hybridSearchHits: HybridSearchHit[];
  nextSchedule: ScheduleRecord | null;
}

/**
 * End-to-end Stage 4 Autonomous Knowledge Radar orchestrator:
 * Sources -> Discovery -> Transcript/Doc Analysis -> Knowledge Store (FTS5) ->
 * Study Plan & Exercise Sync -> Daily Briefing -> Notification Center.
 * Operates strictly within AutonomyGovernance (default OBSERVE — zero external mutations).
 */
export class AutonomousKnowledgeRadar {
  private scheduler?: PersistentScheduler;

  constructor(private readonly options: AutonomousKnowledgeRadarOptions) {
    this.scheduler = options.scheduler;
  }

  public attachScheduler(scheduler: PersistentScheduler): void {
    this.scheduler = scheduler;
  }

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

  /**
   * Stage 5 Mandatory Integrated Flow — Autonomous Knowledge Experience (8 Steps):
   * 1. Understand objective via CommandAnalyzer (local LLM or deterministic fallback)
   * 2. Plan & structure learning goal
   * 3. Research configured sources (Docs, RSS, GitHub, Blogs, YouTube)
   * 4. Process accessible transcripts/audiovisual assets with timestamps
   * 5. Index in Knowledge Library (SQLite FTS5 + local semantic embeddings)
   * 6. Sync Learning Intelligence study plan & exercises
   * 7. Consolidate verifiable Daily Briefing
   * 8. Schedule next recurring radar cycle cleanly (deduplicated)
   */
  public async runKnowledgeExperience(
    input: KnowledgeExperienceInput,
  ): Promise<KnowledgeExperienceReport> {
    // Step 1 & 2: Understand objective & produce validated plan proposal (no direct tool execution)
    let analysis: NaturalCommandAnalysis | null = null;
    if (this.options.commandAnalyzer) {
      analysis = await this.options.commandAnalyzer.analyze({
        input: input.userObjective,
        projectId: input.projectId,
      });
    }

    // Ensure a matching active LearningGoal exists
    const goalTitle = (input.learningGoalTitle ?? input.userObjective).trim().slice(0, 140);
    const existingGoals = this.options.learningEngine.listGoals("ACTIVE");
    let targetGoal = existingGoals.find((g) => g.title.toLowerCase() === goalTitle.toLowerCase());
    if (!targetGoal) {
      targetGoal = this.options.learningEngine.createGoal({
        title: goalTitle,
        description: input.userObjective,
        currentLevel: input.currentLevel ?? "INTERMEDIATE",
        targetLevel: input.targetLevel ?? "ADVANCED",
        weeklyHours: 6,
      });
    }

    // Step 4 (pre/alongside): Process any authorized transcripts or audiovisual inputs
    const processedMedia: MediaAssetRecord[] = [];
    if (this.options.audiovisualPipeline && input.authorizedTranscripts?.length) {
      for (const tr of input.authorizedTranscripts) {
        const asset = await this.options.audiovisualPipeline.processAuthorizedTranscript({
          title: tr.title,
          transcript: tr.transcript,
          sourceUrl: tr.sourceUrl ?? null,
          projectId: input.projectId ?? null,
          language: tr.language,
          origin: "YOUTUBE_CAPTIONS",
        });
        processedMedia.push(asset);
      }
    }

    // Steps 3, 5, 6, 7: Run full Radar Cycle (Research -> Knowledge FTS5 -> Learning -> Briefing)
    const radarReport = await this.runCycle({
      autonomyMode: "OBSERVE",
      sourceIds: input.sourceIds,
      goalIds: [targetGoal.id],
      generateBriefing: true,
      forceAll: input.forceAll ?? true,
      signal: input.signal,
    });

    // Step 5 (semantic indexing + hybrid verification)
    let semanticIndexedCount = 0;
    if (this.options.semanticAdapter) {
      const reindex = await this.options.semanticAdapter.reindexAll({
        onlyMissingOrStale: true,
        signal: input.signal,
      });
      semanticIndexedCount = reindex.status.indexedCount;
    }

    let hybridSearchHits: HybridSearchHit[] = [];
    if (this.options.hybridSearch) {
      const res = await this.options.hybridSearch.search({
        query: input.semanticQuery ?? input.userObjective,
        projectId: input.projectId ?? null,
        mode: "HYBRID",
        limit: 8,
        signal: input.signal,
      });
      hybridSearchHits = res.hits;
    }

    // Step 8: Schedule next recurring radar cycle (avoiding duplicate schedule by name)
    let nextSchedule: ScheduleRecord | null = null;
    const activeScheduler = this.scheduler ?? this.options.scheduler;
    if (activeScheduler && input.scheduleNextIntervalMinutes) {
      const schedName = `Knowledge Experience: ${goalTitle.slice(0, 60)}`;
      const existing = activeScheduler
        .listSchedules()
        .find((s) => s.name === schedName && s.status === "ACTIVE");
      nextSchedule =
        existing ??
        activeScheduler.createSchedule({
          name: schedName,
          objective: input.userObjective,
          jobKind: "KNOWLEDGE_RADAR",
          scheduleKind: "INTERVAL",
          intervalMinutes: input.scheduleNextIntervalMinutes,
          projectId: input.projectId ?? null,
          autonomyMode: "OBSERVE",
          missedRunPolicy: "RUN_ONCE",
          payload: {
            goalIds: [targetGoal.id],
            ...(input.sourceIds?.length ? { sourceIds: input.sourceIds } : {}),
          },
        });
    }

    return {
      analysis,
      radarReport,
      processedMedia,
      semanticIndexedCount,
      hybridSearchHits,
      nextSchedule,
    };
  }
}
