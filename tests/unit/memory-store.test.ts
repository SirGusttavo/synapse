import { describe, expect, it } from "vitest";
import { MemoryError } from "../../src/kernel/errors.js";
import type { ProjectRecord } from "../../src/kernel/work-types.js";
import { MEMORY_CATEGORIES, MemoryStore } from "../../src/modules/memory-store/index.js";
import {
  SqliteMemoryRepository,
  SqliteProjectRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

function seedProjects(db: SynapseDatabase): { projA: ProjectRecord; projB: ProjectRecord } {
  const repo = new SqliteProjectRepository(db.db);
  const now = new Date().toISOString();
  const projA: ProjectRecord = {
    id: "proj-a",
    name: "Project A",
    rootPath: "C:\\tmp\\proj-a",
    description: "",
    status: "ACTIVE",
    policyFilePath: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
  const projB: ProjectRecord = {
    ...projA,
    id: "proj-b",
    name: "Project B",
    rootPath: "C:\\tmp\\proj-b",
  };
  repo.create(projA);
  repo.create(projB);
  return { projA, projB };
}

describe("MemoryStore", () => {
  it("supports all 8 categories, origin distinction, selective retrieval, updates, and invalidation", () => {
    const db = new SynapseDatabase(":memory:");
    try {
      const { projA } = seedProjects(db);
      const store = new MemoryStore({ repository: new SqliteMemoryRepository(db.db) });

      expect(MEMORY_CATEGORIES).toHaveLength(8);

      const observed = store.record({
        projectId: projA.id,
        category: "PROJECT_STRUCTURE",
        title: "Source layout",
        content: "src/ contains modules and tests/ contains Vitest specs.",
        origin: "OBSERVED",
        sourceRef: "file:src/",
      });

      const inferred = store.record({
        projectId: projA.id,
        category: "TECHNICAL_DECISIONS",
        title: "State management hypothesis",
        content: "Likely uses SQLite WAL for durability.",
        origin: "INFERRED",
        sourceRef: "agent:analysis",
      });

      const userInstruction = store.record({
        projectId: projA.id,
        category: "USER_INSTRUCTIONS",
        title: "Read-only rule",
        content: "Never push changes automatically.",
        origin: "USER_PROVIDED",
        sourceRef: "user:cli",
      });

      expect(store.listByProject(projA.id)).toHaveLength(3);
      expect(store.listByProject(projA.id, { origin: "OBSERVED" })).toHaveLength(1);
      expect(store.listByProject(projA.id, { category: "USER_INSTRUCTIONS" })[0]?.id).toBe(
        userInstruction.id,
      );

      const updated = store.update(projA.id, observed.id, {
        content: "src/ contains kernel, runtime, storage, and modules.",
      });
      expect(updated.content).toContain("kernel");

      const invalidated = store.invalidate(projA.id, inferred.id, "Superseded by observed fact");
      expect(invalidated.status).toBe("INVALIDATED");
      expect(invalidated.invalidatedReason).toBe("Superseded by observed fact");

      // Active listing excludes invalidated entries by default
      expect(store.listByProject(projA.id)).toHaveLength(2);
      expect(store.listByProject(projA.id, { includeInvalidated: true })).toHaveLength(3);

      // Updating an invalidated entry is rejected
      expect(() => store.update(projA.id, inferred.id, { content: "should fail" })).toThrow(
        MemoryError,
      );

      const md = store.exportMarkdownSummary(projA.id);
      expect(md).toContain("PROJECT_STRUCTURE");
      expect(md).toContain("[OBSERVED]");
      expect(md).not.toContain("Superseded");
    } finally {
      db.close();
    }
  });

  it("enforces strict isolation between projects and redacts secrets before persisting", () => {
    const db = new SynapseDatabase(":memory:");
    try {
      const { projA, projB } = seedProjects(db);
      const store = new MemoryStore({ repository: new SqliteMemoryRepository(db.db) });

      const entryA = store.record({
        projectId: projA.id,
        category: "KNOWN_ISSUES",
        title: "Leaked credential test",
        content:
          "Found api_key=AIzaSyDummySecretValue1234567890 and -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----",
        origin: "OBSERVED",
        sourceRef: "audit:scan",
        metadata: { token: "sk-ant-secret1234567890", safeKey: "ok" },
      });

      // Verify secret redaction in persisted SQLite record
      expect(entryA.content).not.toContain("AIzaSyDummySecretValue1234567890");
      expect(entryA.content).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC");
      expect(entryA.content).toContain("[REDACTED]");
      expect(entryA.metadata.token).toBe("[REDACTED]");
      expect(entryA.metadata.safeKey).toBe("ok");

      // Project B cannot see, update, or invalidate Project A's memory
      expect(store.listByProject(projB.id)).toHaveLength(0);
      expect(store.getById(projB.id, entryA.id)).toBeNull();
      expect(() => store.update(projB.id, entryA.id, { title: "Tamper" })).toThrow(MemoryError);
      expect(() => store.invalidate(projB.id, entryA.id, "Tamper")).toThrow(MemoryError);
    } finally {
      db.close();
    }
  });
});
