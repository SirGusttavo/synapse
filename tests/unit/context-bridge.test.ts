import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkError } from "../../src/kernel/errors.js";
import { ContextBridge } from "../../src/modules/context-bridge/index.js";
import { MemoryStore } from "../../src/modules/memory-store/index.js";
import { ProjectRegistry } from "../../src/modules/project-registry/index.js";
import {
  SqliteMemoryRepository,
  SqliteProjectRepository,
  SqliteWorkRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-ctx-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ContextBridge", () => {
  it("prioritizes memories by category/origin/relevance, enforces maxChars, and tracks truncated sections", () => {
    const dirA = createTempDir("synapse-ctx-a-");
    const db = new SynapseDatabase(":memory:");
    try {
      const registry = new ProjectRegistry({
        repository: new SqliteProjectRepository(db.db),
      });
      const workRepo = new SqliteWorkRepository(db.db);
      const memoryStore = new MemoryStore({
        repository: new SqliteMemoryRepository(db.db),
      });
      const bridge = new ContextBridge({
        projectRegistry: registry,
        workRepository: workRepo,
        memoryStore,
      });

      const projA = registry.registerProject({
        name: "Alpha",
        rootPath: dirA,
        description: "Test project alpha",
      });

      memoryStore.record({
        projectId: projA.id,
        category: "COMPLETED_WORK",
        title: "Old finished task",
        content: "X".repeat(600),
        origin: "INFERRED",
        sourceRef: "work:old",
      });

      memoryStore.record({
        projectId: projA.id,
        category: "USER_INSTRUCTIONS",
        title: "Critical safety instruction",
        content: "Always keep database migrations idempotent.",
        origin: "USER_PROVIDED",
        sourceRef: "user:policy",
      });

      // Sensitive file sourceRef must be excluded from context injection
      memoryStore.record({
        projectId: projA.id,
        category: "CURRENT_STATE",
        title: "Env note",
        content: "Should not be injected because sourceRef points to .env",
        origin: "OBSERVED",
        sourceRef: "file:.env",
      });

      const bundle = bridge.buildContext({
        projectId: projA.id,
        query: "migrations idempotent",
        maxChars: 1100,
      });

      expect(bundle.estimatedChars).toBeLessThanOrEqual(1100);
      expect(bundle.systemInstruction.length).toBeLessThanOrEqual(1100);
      expect(bundle.relevantMemories[0]?.category).toBe("USER_INSTRUCTIONS");
      expect(bundle.systemInstruction).toContain("Always keep database migrations idempotent.");
      expect(bundle.systemInstruction).not.toContain("Should not be injected");
      expect(bundle.truncatedSections).toContain("relevant_memories");
      expect(bundle.includedSections.some((s) => s.name === "security_constraints")).toBe(true);
      expect(bundle.selectionReasons?.[0]?.category).toBe("USER_INSTRUCTIONS");
      expect(
        bundle.selectionReasons?.[0]?.reasons.some((r) => r.includes("USER_INSTRUCTIONS")),
      ).toBe(true);
      expect(
        bundle.excludedItems?.some(
          (item) => item.reason === "sensitive_source_ref" && item.title === "Env note",
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("strictly isolates projects and rejects cross-project work context requests", () => {
    const dirA = createTempDir("synapse-ctx-iso-a-");
    const dirB = createTempDir("synapse-ctx-iso-b-");
    const db = new SynapseDatabase(":memory:");
    try {
      const registry = new ProjectRegistry({
        repository: new SqliteProjectRepository(db.db),
      });
      const workRepo = new SqliteWorkRepository(db.db);
      const memoryStore = new MemoryStore({
        repository: new SqliteMemoryRepository(db.db),
      });
      const bridge = new ContextBridge({
        projectRegistry: registry,
        workRepository: workRepo,
        memoryStore,
      });

      const projA = registry.registerProject({ name: "Proj A", rootPath: dirA });
      const projB = registry.registerProject({ name: "Proj B", rootPath: dirB });

      memoryStore.record({
        projectId: projA.id,
        category: "PROJECT_OVERVIEW",
        title: "Alpha secret codename",
        content: "CODENAME_ALPHA_ONLY",
        origin: "OBSERVED",
        sourceRef: "file:README.md",
      });

      memoryStore.record({
        projectId: projB.id,
        category: "PROJECT_OVERVIEW",
        title: "Beta secret codename",
        content: "CODENAME_BETA_ONLY",
        origin: "OBSERVED",
        sourceRef: "file:README.md",
      });

      const now = new Date().toISOString();
      const workB = workRepo.createWork({
        id: "work-b",
        projectId: projB.id,
        title: "Work B",
        objective: "Inspect B",
        description: "",
        status: "DRAFT",
        priority: "MEDIUM",
        version: 1,
        plan: null,
        report: null,
        linkedSessionId: null,
        metadata: {},
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        completedAt: null,
        lastActivityAt: now,
      });

      const bundleA = bridge.buildContext({ projectId: projA.id });
      expect(bundleA.systemInstruction).toContain("CODENAME_ALPHA_ONLY");
      expect(bundleA.systemInstruction).not.toContain("CODENAME_BETA_ONLY");

      // Cross-project workId request throws WorkError
      expect(() => bridge.buildContext({ projectId: projA.id, workId: workB.id })).toThrow(
        WorkError,
      );
    } finally {
      db.close();
    }
  });
});
