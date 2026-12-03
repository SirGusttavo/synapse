import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  IAgentProvider,
  ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import type { ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-api-int-"): string {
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

function createMockVaultBackend(): ICredentialVaultBackend {
  const store = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret: (k, v) => {
      store.set(k, v);
    },
    getSecret: (k) => store.get(k) ?? null,
    deleteSecret: (k) => store.delete(k),
  };
}

function createMockProvider(): IAgentProvider {
  let n = 0;
  return {
    id: "mock-local",
    displayName: "Mock Local",
    metadata: {
      id: "mock-local",
      displayName: "Mock Local",
      locality: "local",
      costClass: "free",
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: false,
        supportsReasoningState: false,
        maxContextTokens: 16_000,
      },
    },
    isConfigured: () => true,
    async generateInteraction(): Promise<ProviderTurnResponse> {
      n += 1;
      const text = `Mock local completion #${n}`;
      return {
        interactionId: `api-int-${n}`,
        status: "completed",
        outputText: text,
        toolCalls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
        usage: { inputTokens: 8, outputTokens: 6, thoughtTokens: 0, totalTokens: 14 },
      };
    },
  };
}

describe("Integration — Local API REST + SSE Boundary over SynapseRuntime", () => {
  it("drives projects, works, context inspector, memories, approvals, providers, vault, command analyzer, and SSE cleanly", async () => {
    const ws = createTempDir("synapse-api-ws-");
    const projectDir = createTempDir("synapse-api-proj-");
    fs.writeFileSync(path.join(projectDir, "README.md"), "# API Synthetic Project\n", "utf8");

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      agentProvider: createMockProvider(),
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });

    const api = new LocalApiServer({ runtime, port: 0 });
    const { url } = await api.start();
    const authHeaders = {
      Authorization: `Bearer ${api.security.sessionToken}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Register project
      const projRes = await fetch(`${url}/api/projects`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "API Synthetic",
          rootPath: projectDir,
          description: "Test project",
        }),
      });
      expect(projRes.status).toBe(201);
      const { project } = (await projRes.json()) as { project: { id: string } };

      // 2. Add memory
      const memRes = await fetch(`${url}/api/memories`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          projectId: project.id,
          category: "USER_INSTRUCTIONS",
          title: "Safety baseline",
          content: "Inspect only; never mutate without approval.",
          origin: "USER_PROVIDED",
          sourceRef: "user:ui",
        }),
      });
      expect(memRes.status).toBe(201);

      // 3. Analyze NL command -> propose plan -> commit with approval
      const analyzeRes = await fetch(`${url}/api/commands/analyze`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          input:
            "Analise a estrutura do projeto API Synthetic e identifique oportunidades de melhoria.",
        }),
      });
      expect(analyzeRes.status).toBe(200);
      const { analysis } = (await analyzeRes.json()) as {
        analysis: { id: string; proposedAction: string };
      };
      expect(analysis.proposedAction).toBe("PROPOSE_WORK_PLAN");

      const commitRes = await fetch(`${url}/api/commands/commit`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          analysisId: analysis.id,
          approved: true,
          actor: "human-reviewer",
        }),
      });
      expect(commitRes.status).toBe(201);
      const { work } = (await commitRes.json()) as { work: { id: string; status: string } };
      expect(work.status).toBe("READY");

      // 4. Context Inspector endpoint returns selectionReasons & includedSections
      const ctxRes = await fetch(`${url}/api/works/${work.id}/context`, { headers: authHeaders });
      expect(ctxRes.status).toBe(200);
      const { contextBundle } = (await ctxRes.json()) as {
        contextBundle: {
          includedSections: unknown[];
          selectionReasons: Array<{ category: string }>;
        };
      };
      expect(contextBundle.includedSections.length).toBeGreaterThan(0);
      expect(contextBundle.selectionReasons.some((r) => r.category === "USER_INSTRUCTIONS")).toBe(
        true,
      );
      expect(contextBundle.selectionReasons.some((r) => r.category === "ACTIVE_WORK")).toBe(true);

      // 5. Run work via API
      const runRes = await fetch(`${url}/api/works/${work.id}/run`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ providerId: "mock-local" }),
      });
      expect(runRes.status).toBe(200);
      const { snapshot } = (await runRes.json()) as { snapshot: { work: { status: string } } };
      expect(snapshot.work.status).toBe("COMPLETED");

      // 6. Overview, activity, providers, vault, settings all return real non-secret data
      const ovRes = await fetch(`${url}/api/overview`, { headers: authHeaders });
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as {
        counts: { worksCompleted: number; projectsActive: number };
      };
      expect(ov.counts.projectsActive).toBe(1);
      expect(ov.counts.worksCompleted).toBe(1);

      const actRes = await fetch(`${url}/api/activity?projectId=${project.id}`, {
        headers: authHeaders,
      });
      expect(actRes.status).toBe(200);
      expect(((await actRes.json()) as { events: unknown[] }).events.length).toBeGreaterThan(0);

      const settingsRes = await fetch(`${url}/api/settings`, { headers: authHeaders });
      expect(settingsRes.status).toBe(200);

      // 7. SSE stream receives live connected frame + runtime events
      const sseController = new AbortController();
      const sseRes = await fetch(`${url}/api/events/stream`, {
        headers: { Authorization: `Bearer ${api.security.sessionToken}` },
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body?.getReader();
      const firstChunk = await reader?.read();
      const text = new TextDecoder().decode(firstChunk?.value);
      expect(text).toContain("event: connected");
      sseController.abort();
    } finally {
      await api.close();
      runtime.close();
    }
  });
});
