import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DailyBriefingService, NotificationCenter } from "../../src/modules/briefing/index.js";
import { KnowledgePipeline } from "../../src/modules/knowledge-pipeline/index.js";
import { LearningIntelligenceEngine } from "../../src/modules/learning-intelligence/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";
import {
  SqliteBriefingRepository,
  SqliteKnowledgeRepository,
  SqliteLearningRepository,
  SqliteNotificationRepository,
  SqliteResearchRepository,
  SqliteSchedulerRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-learn-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Stage 4 — Learning Intelligence, Adaptive Revision, Daily Briefing & Notification Center", () => {
  it("generates grounded study plans, tracks evidence-based progress, triggers adaptive revision on low score, and consolidates verifiable Daily Briefings", async () => {
    const ws = createTempDir();
    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    const secondDb = new SynapseDatabase(path.join(ws, ".synapse", "synapse.db"));
    try {
      const db = secondDb.db;
      const researchRepo = new SqliteResearchRepository(db);
      const knowledgeRepo = new SqliteKnowledgeRepository(db);
      const learningRepo = new SqliteLearningRepository(db);
      const briefingRepo = new SqliteBriefingRepository(db);
      const notifRepo = new SqliteNotificationRepository(db);
      const schedRepo = new SqliteSchedulerRepository(db);

      const pipeline = new KnowledgePipeline({
        knowledgeRepository: knowledgeRepo,
        researchRepository: researchRepo,
      });
      const learning = new LearningIntelligenceEngine({
        learningRepository: learningRepo,
        knowledgeRepository: knowledgeRepo,
        eventBus: runtime.eventBus,
      });
      const notifications = new NotificationCenter(notifRepo, runtime.eventBus);
      const briefings = new DailyBriefingService({
        briefingRepository: briefingRepo,
        researchRepository: researchRepo,
        knowledgeRepository: knowledgeRepo,
        learningRepository: learningRepo,
        schedulerRepository: schedRepo,
        workEngine: runtime.workEngine,
        approvalCenter: runtime.approvalCenter,
        providerManager: runtime.providerManager,
        notificationCenter: notifications,
        eventBus: runtime.eventBus,
      });

      // Seed a real discovered & ingested knowledge item about SQL/Data Engineering
      const now = new Date().toISOString();
      const src = researchRepo.saveSource({
        id: "src-sql",
        name: "SQLite Official Docs",
        url: "https://www.sqlite.org/fts5.html",
        category: "database",
        type: "OFFICIAL_DOCS",
        pollIntervalMinutes: 60,
        status: "ACTIVE",
        lastCheckedAt: now,
        config: {},
        errorHistory: [],
        createdAt: now,
        updatedAt: now,
      });
      const disc = researchRepo.upsertDiscovered({
        id: "disc-sql",
        sourceId: src.id,
        topicIds: [],
        externalId: "fts5",
        canonicalUrl: "https://www.sqlite.org/fts5.html",
        title: "SQLite FTS5 Extension and SQL Indexing",
        author: "SQLite",
        publishedAt: now,
        contentAccessMode: "DOCUMENT_TEXT",
        rawExcerpt:
          "SQLite FTS5 provides full-text search with BM25 ranking, SQL JOIN queries, and ACID transactions for local data engineering.",
        contentHash: "hash-sql-1",
        relevanceScore: 85,
        status: "DISCOVERED",
        knowledgeItemId: null,
        metadata: {},
        discoveredAt: now,
      }).item;
      const ingested = await pipeline.ingestDiscoveredItem(disc);

      // 1. Create Learning Goal and generate Study Plan (only real knowledge linked, estimates clearly flagged)
      const goal = learning.createGoal({
        title: "Engenharia de Dados com SQL e Python",
        description: "Dominar SQL, modelagem relacional, ETL incremental e SQLite FTS5.",
        currentLevel: "BEGINNER",
        targetLevel: "ADVANCED",
        weeklyHours: 8,
        priority: "HIGH",
      });
      const plan = learning.generateStudyPlan(goal.id);
      expect(plan.modules.length).toBeGreaterThanOrEqual(3);
      expect(plan.estimateDisclaimer).toContain("estimativas");
      expect(plan.modules[0]?.isEstimate).toBe(true);
      expect(plan.modules[0]?.knowledgeItemIds).toContain(ingested.item.id);

      // Consuming/identifying knowledge NEVER marks competency as DEMONSTRATED!
      const initialProgress = learning.listProgress(goal.id);
      expect(initialProgress.length).toBeGreaterThanOrEqual(1);
      expect(initialProgress.every((p) => p.status === "IDENTIFIED")).toBe(true);

      // 2. Generate exercise and submit weak answer -> triggers Adaptive Learning revision!
      const secondMod = plan.modules[1];
      expect(secondMod).toBeDefined();
      const ex = learning.generateExerciseForModule(
        goal.id,
        (secondMod as { id: string }).id,
        ingested.item,
      );
      expect(ex.rubric.length).toBeGreaterThanOrEqual(2);
      expect(ex.referenceSolution.length).toBeGreaterThan(20);

      const weakResult = learning.submitExerciseAnswer(ex.id, "Não sei ainda.");
      expect(weakResult.submission.passed).toBe(false);
      expect(weakResult.exercise.status).toBe("NEEDS_REVIEW");
      expect(weakResult.adaptation).not.toBeNull();
      expect(weakResult.adaptation?.action).toBe("ADD_REVIEW");
      expect(learning.listAdaptations(goal.id).length).toBe(1);

      // Adaptive revision inserted a REVIEW exercise
      const allEx = learning.listExercises({ goalId: goal.id });
      const reviewEx = allEx.find((e) => e.kind === "REVIEW");
      expect(reviewEx).toBeDefined();

      // 3. Submit thorough answer covering all expected keywords -> passes & advances competency to DEMONSTRATED
      const strongAnswer = `Explicação completa aplicando ${ex.expectedKeywords.join(", ")} com integridade referencial, validação explícita de esquema, uso de índices e transação atômica verificada em ambiente controlado.`;
      const strongResult = learning.submitExerciseAnswer(ex.id, strongAnswer);
      expect(strongResult.submission.passed).toBe(true);
      expect(strongResult.submission.score).toBeGreaterThanOrEqual(85);
      expect(learning.listProgress(goal.id).some((p) => p.status === "DEMONSTRATED")).toBe(true);

      // 4. Generate Daily Briefing with real links, compare periods, export HTML, verify notification
      const b1 = briefings.generate();
      expect(b1.title).toContain("SYNAPSE — DAILY BRIEFING");
      expect(b1.sections.discoveries.length).toBe(1);
      expect(b1.sections.knowledge.length).toBe(1);
      expect(b1.sections.studies.length).toBeGreaterThanOrEqual(2);
      expect(b1.markdown).toContain("https://www.sqlite.org/fts5.html");
      expect(briefings.exportHtml(b1.id)).toContain("<!doctype html>");

      const b2 = briefings.generate({ notify: false });
      const cmp = briefings.comparePeriods(b1.id, b2.id);
      expect(cmp.deltas.knowledge).toBe(0);

      // Notification created for Daily Briefing and respects externalOptIn=false default
      expect(notifications.getPreferences().externalOptIn).toBe(false);
      const notifs = notifications.list({ unreadOnly: true });
      expect(notifs.some((n) => n.kind === "DAILY_BRIEFING")).toBe(true);
    } finally {
      secondDb.close();
      runtime.close();
    }
  });
});
