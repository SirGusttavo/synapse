import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, ProjectError, ValidationError } from "../../src/kernel/errors.js";
import { SynapseEventBus } from "../../src/kernel/events.js";
import { ProjectRegistry } from "../../src/modules/project-registry/index.js";
import { SqliteProjectRepository, SynapseDatabase } from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-proj-test-"): string {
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

describe("ProjectRegistry", () => {
  it("registers, queries, updates, archives, and reactivates projects with secret redaction", () => {
    const projectDir = createTempDir("synapse-proj-a-");
    const database = new SynapseDatabase(":memory:");
    const eventBus = new SynapseEventBus();
    const events: string[] = [];
    eventBus.on("project:updated", (p) => events.push(`${p.id}:${p.status}`));

    try {
      const registry = new ProjectRegistry({
        repository: new SqliteProjectRepository(database.db),
        eventBus,
      });

      const created = registry.registerProject({
        name: "Alpha App",
        rootPath: projectDir,
        description: "Demo project with secret token=supersecretvalue123",
        metadata: {
          stack: ["typescript", "node"],
          notes: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890",
        },
      });

      expect(created.status).toBe("ACTIVE");
      expect(created.description).toContain("[REDACTED]");
      expect(created.description).not.toContain("supersecretvalue123");
      expect(created.metadata.notes).toContain("[REDACTED]");
      expect(created.metadata.notes).not.toContain("eyJhbGciOiJIUzI1NiJ9");

      expect(registry.getProjectById(created.id)?.name).toBe("Alpha App");
      expect(registry.listProjects()).toHaveLength(1);

      const updated = registry.updateProject(created.id, {
        name: "Alpha App v2",
        metadata: { defaultBranch: "main" },
      });
      expect(updated.name).toBe("Alpha App v2");
      expect(updated.metadata.stack).toEqual(["typescript", "node"]);
      expect(updated.metadata.defaultBranch).toBe("main");

      const archived = registry.archiveProject(created.id);
      expect(archived.status).toBe("ARCHIVED");
      expect(archived.archivedAt).not.toBeNull();
      expect(registry.listProjects()).toHaveLength(0);
      expect(registry.listProjects({ includeArchived: true })).toHaveLength(1);

      // Archived project cannot be resolved as an authorized workspace
      expect(() => registry.resolveAuthorizedWorkspace(created.id)).toThrow(ProjectError);

      const reactivated = registry.activateProject(created.id);
      expect(reactivated.status).toBe("ACTIVE");
      expect(reactivated.archivedAt).toBeNull();
      expect(events.length).toBeGreaterThanOrEqual(4);
    } finally {
      database.close();
    }
  });

  it("rejects invalid paths, duplicate rootPath, and malformed .synapse/policy.jsonc fail-closed", () => {
    const baseDir = createTempDir("synapse-proj-invalid-");
    const filePath = path.join(baseDir, "not-a-dir.txt");
    fs.writeFileSync(filePath, "hello", "utf8");

    const badPolicyDir = createTempDir("synapse-proj-bad-policy-");
    fs.mkdirSync(path.join(badPolicyDir, ".synapse"), { recursive: true });
    fs.writeFileSync(
      path.join(badPolicyDir, ".synapse", "policy.jsonc"),
      "{ invalid jsonc",
      "utf8",
    );

    const database = new SynapseDatabase(":memory:");
    try {
      const registry = new ProjectRegistry({
        repository: new SqliteProjectRepository(database.db),
      });

      expect(() =>
        registry.registerProject({ name: "Missing", rootPath: path.join(baseDir, "missing") }),
      ).toThrow(ProjectError);

      expect(() => registry.registerProject({ name: "File", rootPath: filePath })).toThrow(
        ProjectError,
      );

      expect(() =>
        registry.registerProject({ name: "UNC", rootPath: "\\\\server\\share\\folder" }),
      ).toThrow(ProjectError);

      expect(() =>
        registry.registerProject({ name: "BadName", rootPath: baseDir, description: "" }),
      ).not.toThrow();

      // Duplicate rootPath rejected
      expect(() => registry.registerProject({ name: "Duplicate", rootPath: baseDir })).toThrow(
        ProjectError,
      );

      // Malformed policy fails closed
      expect(() => registry.registerProject({ name: "BadPolicy", rootPath: badPolicyDir })).toThrow(
        ConfigError,
      );

      // Invalid schema rejected
      expect(() => registry.registerProject({ name: "", rootPath: baseDir })).toThrow(
        ValidationError,
      );
    } finally {
      database.close();
    }
  });

  it("enforces strict isolation between projects and detects removed project directories", () => {
    const parent = createTempDir("synapse-iso-");
    const projADir = path.join(parent, "proj");
    const projBDir = path.join(parent, "proj-extra");
    fs.mkdirSync(projADir, { recursive: true });
    fs.mkdirSync(projBDir, { recursive: true });
    fs.writeFileSync(path.join(projADir, "a.txt"), "A", "utf8");
    fs.writeFileSync(path.join(projBDir, "b.txt"), "B", "utf8");

    const database = new SynapseDatabase(":memory:");
    try {
      const registry = new ProjectRegistry({
        repository: new SqliteProjectRepository(database.db),
      });

      const projA = registry.registerProject({ name: "Project A", rootPath: projADir });
      const projB = registry.registerProject({ name: "Project B", rootPath: projBDir });

      // Valid intra-project path passes
      const resolvedA = registry.assertPathIsolatedToProject(projA.id, "a.txt");
      expect(resolvedA.toLowerCase()).toContain("a.txt");

      // Cross-project path and sibling prefix collision MUST be rejected
      expect(() =>
        registry.assertPathIsolatedToProject(projA.id, path.join(projBDir, "b.txt")),
      ).toThrow(ProjectError);
      expect(() => registry.assertPathIsolatedToProject(projA.id, "../proj-extra/b.txt")).toThrow(
        ProjectError,
      );

      // Path resolution maps strictly to owning project
      expect(registry.resolveProjectByPath(path.join(projADir, "a.txt"))?.id).toBe(projA.id);
      expect(registry.resolveProjectByPath(path.join(projBDir, "b.txt"))?.id).toBe(projB.id);

      // Directory verification detects deleted folder
      fs.rmSync(projBDir, { recursive: true, force: true });
      const check = registry.verifyProjectDirectory(projB.id);
      expect(check.valid).toBe(false);
      expect(check.exists).toBe(false);
      expect(() => registry.resolveAuthorizedWorkspace(projB.id)).toThrow(ProjectError);
    } finally {
      database.close();
    }
  });
});
