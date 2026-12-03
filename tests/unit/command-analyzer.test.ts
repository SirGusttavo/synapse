import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CommandAnalyzerError } from "../../src/kernel/errors.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-cmd-analyzer-"): string {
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

describe("CommandAnalyzer — Natural Language to Structured Intent & Plan Proposal", () => {
  it("handles read-only analysis requests, mutating requests with approval, grounded status queries, and missing info", async () => {
    const ws = createTempDir("synapse-ca-ws-");
    const alphaDir = createTempDir("synapse-ca-alpha-");
    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const alpha = runtime.projectRegistry.registerProject({
        name: "Alpha Core",
        rootPath: alphaDir,
        description: "Synthetic project Alpha",
      });
      runtime.memoryStore.record({
        projectId: alpha.id,
        category: "CURRENT_STATE",
        title: "Milestone status",
        content: "Core API is stable and test suite is green.",
        origin: "OBSERVED",
        sourceRef: "test:seed",
      });

      // 1. Read-only project analysis proposal
      const analysis = await runtime.commandAnalyzer.analyze({
        input: "Analise a estrutura do projeto Alpha Core e identifique oportunidades de melhoria.",
      });
      expect(analysis.intent).toBe("ANALYZE_PROJECT");
      expect(analysis.resolvedProjectId).toBe(alpha.id);
      expect(analysis.scope).toBe("read-only");
      expect(analysis.riskLevel).toBe("LOW");
      expect(analysis.proposedAction).toBe("PROPOSE_WORK_PLAN");
      expect(analysis.requiresApproval).toBe(true);
      expect(analysis.proposedPlan?.tasks.length).toBeGreaterThanOrEqual(3);

      // Must NOT create any work before explicit human approval!
      expect(runtime.workEngine.listWorks()).toHaveLength(0);
      await expect(
        runtime.commandAnalyzer.commitProposal(analysis.id, {
          approved: false,
          actor: "human-operator",
        }),
      ).rejects.toThrow(CommandAnalyzerError);

      // Committing with explicit approval creates & plans work cleanly via WorkEngine
      const committed = await runtime.commandAnalyzer.commitProposal(analysis.id, {
        approved: true,
        actor: "human-operator",
      });
      expect(committed.work.status).toBe("READY");
      expect(committed.tasks.length).toBeGreaterThanOrEqual(3);

      // 2. Mutating request classifies as HIGH risk and requires approval
      const mutate = await runtime.commandAnalyzer.analyze({
        input: "Organize os arquivos temporarios deste projeto.",
      });
      expect(mutate.intent).toBe("MODIFY_WORKSPACE");
      expect(mutate.resolvedProjectId).toBe(alpha.id);
      expect(mutate.riskLevel).toBe("HIGH");
      expect(mutate.requiresApproval).toBe(true);
      expect(mutate.proposedPlan).not.toBeNull();

      // 3. Status query answers from real MemoryStore & WorkEngine without creating a work
      const worksBeforeQuery = runtime.workEngine.listWorks().length;
      const query = await runtime.commandAnalyzer.analyze({
        input: "Me explique como esta o desenvolvimento do Alpha Core.",
      });
      expect(query.intent).toBe("QUERY_STATUS");
      expect(query.proposedAction).toBe("ANSWER_ONLY");
      expect(query.requiresApproval).toBe(false);
      expect(query.queryResponse).toContain("Alpha Core");
      expect(query.queryResponse).toContain("Core API is stable");
      expect(runtime.workEngine.listWorks()).toHaveLength(worksBeforeQuery);

      // 4. Unregistered project / ambiguous request reports missingInformation instead of inventing
      const unknown = await runtime.commandAnalyzer.analyze({
        input: "Analise o projeto InexistenteXYZ e identifique pendencias.",
      });
      expect(unknown.proposedAction).toBe("REQUEST_CLARIFICATION");
      expect(unknown.missingInformation.length).toBeGreaterThan(0);
    } finally {
      runtime.close();
    }
  });
});
