import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { SynapseEventBus } from "../../src/kernel/events.js";
import type { ProjectRecord } from "../../src/kernel/work-types.js";
import {
  AgentGateway,
  GeminiProvider,
  ProviderManager,
  ProviderRouter,
} from "../../src/modules/agent-gateway/index.js";
import {
  CommandAnalyzer,
  LlmAssistedCommandAnalysisStrategy,
} from "../../src/modules/command-analyzer/index.js";
import { ContextBridge } from "../../src/modules/context-bridge/index.js";
import { MemoryStore } from "../../src/modules/memory-store/index.js";
import { LlmAssistedPlanStrategy, Planner } from "../../src/modules/planner/index.js";
import { ProjectRegistry } from "../../src/modules/project-registry/index.js";
import { WorkEngine } from "../../src/modules/work-engine/index.js";
import {
  SqliteIntelligenceRepository,
  SqliteMemoryRepository,
  SqliteProjectRepository,
  SqliteProviderConfigRepository,
  SqliteWorkRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn();
  }
});

async function startMockOllamaServer(handler: {
  models?: string[];
  chatHandler: (body: Record<string, unknown>, res: http.ServerResponse) => void;
  embedHandler?: (body: Record<string, unknown>, res: http.ServerResponse) => void;
}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const models = handler.models ?? ["llama3.2:3b", "nomic-embed-text"];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url === "/api/tags" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: models.map((name) => ({
              name,
              size: 1_500_000_000,
              details: { family: "llama", parameter_size: "3B" },
            })),
          }),
        );
        return;
      }
      if (req.url === "/api/show" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            capabilities: ["completion", "tools"],
            model_info: { "llama.context_length": 16384 },
          }),
        );
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        handler.chatHandler(body, res);
        return;
      }
      if (req.url === "/api/embed" && req.method === "POST" && handler.embedHandler) {
        handler.embedHandler(body, res);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  cleanupCallbacks.push(close);
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

describe("Frente A — ProviderRouter, Streaming, LLM Planner & CommandAnalyzer", () => {
  it("routes profiles, blocks paid providers, validates structured JSON, streams NDJSON, handles cancellation, and records telemetry", async () => {
    const db = new SynapseDatabase(":memory:");
    cleanupCallbacks.push(() => db.close());

    const eventBus = new SynapseEventBus();
    const gateway = new AgentGateway({
      defaultProvider: new GeminiProvider({ apiKey: undefined }),
      requestTimeoutMs: 10_000,
      maxRetries: 0,
    });
    const providerRepo = new SqliteProviderConfigRepository(db.db);
    const intelRepo = new SqliteIntelligenceRepository(db.db);
    const providerManager = new ProviderManager({
      repository: providerRepo,
      gateway,
      eventBus,
    });

    const router = new ProviderRouter({
      providerManager,
      gateway,
      intelligenceRepository: intelRepo,
      eventBus,
      allowPaidProviders: () => false,
    });

    // 1. Offline + paid provider blocked => deterministic fallback
    const offlineDecision = await router.route("CLASSIFICATION");
    expect(offlineDecision.strategy).toBe("DETERMINISTIC_FALLBACK");
    expect(offlineDecision.paidProviderBlocked).toBe(true);

    // 2. Start local mock Ollama server
    let mode: "structured" | "invalid" | "stream" | "slow" = "structured";
    const mockOllama = await startMockOllamaServer({
      chatHandler: (body, res) => {
        if (mode === "stream" && body.stream === true) {
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.write(`${JSON.stringify({ message: { content: "Hello " }, done: false })}\n`);
          setTimeout(() => {
            res.write(
              `${JSON.stringify({
                message: { content: "SYNAPSE!" },
                done: true,
                prompt_eval_count: 12,
                eval_count: 4,
              })}\n`,
            );
            res.end();
          }, 20);
          return;
        }
        if (mode === "slow") {
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.write(`${JSON.stringify({ message: { content: "part1" }, done: false })}\n`);
          // leave open so AbortSignal cancels it
          setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 5_000);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        const content =
          mode === "invalid"
            ? "this is not json at all"
            : JSON.stringify({ topic: "backend", priority: "HIGH" });
        res.end(
          JSON.stringify({
            message: { role: "assistant", content },
            done: true,
            prompt_eval_count: 20,
            eval_count: 15,
          }),
        );
      },
      embedHandler: (body, res) => {
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? "")];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embeddings: inputs.map(() => [0.25, 0.5, 0.75, 0.1]) }));
      },
    });

    providerManager.saveProvider({
      id: "ollama-local",
      type: "ollama",
      displayName: "Local Ollama",
      baseUrl: mockOllama.baseUrl,
      defaultModel: "llama3.2:3b",
      enabled: true,
      isDefault: true,
    });

    // 3. Structured JSON validation succeeds
    const schema = z
      .object({ topic: z.string(), priority: z.enum(["LOW", "MEDIUM", "HIGH"]) })
      .strict();
    const structured = await router.invokeStructuredJson(
      {
        profile: "CLASSIFICATION",
        systemInstruction: "Return JSON",
        prompt: "Classify backend priority",
      },
      schema,
    );
    expect(structured.data).toEqual({ topic: "backend", priority: "HIGH" });
    expect(structured.result.decision.providerId).toBe("ollama-local");

    // 4. Non-existent preferred model rejected cleanly
    const missingModelDecision = await router.route("CLASSIFICATION", {
      providerId: "ollama-local",
      model: "does-not-exist:99b",
    });
    expect(missingModelDecision.strategy).toBe("DETERMINISTIC_FALLBACK");

    // 5. Invalid JSON records invalidOutput telemetry and throws RouterError
    mode = "invalid";
    await expect(
      router.invokeStructuredJson(
        {
          profile: "STRUCTURED_EXTRACTION",
          systemInstruction: "Return JSON",
          prompt: "Extract",
        },
        schema,
      ),
    ).rejects.toThrow(/valid JSON/i);

    // 6. Real NDJSON streaming
    mode = "stream";
    const deltas: string[] = [];
    const streamed = await router.invokeText({
      profile: "SUMMARIZATION",
      systemInstruction: "Summarize",
      prompt: "Say hello",
      onDelta: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(["Hello ", "SYNAPSE!"]);
    expect(streamed.outputText).toBe("Hello SYNAPSE!");

    // 7. Context limit exceeded check
    await expect(
      router.invokeText({
        profile: "SUMMARIZATION",
        systemInstruction: "x".repeat(500),
        prompt: "y".repeat(600),
        maxContextChars: 900,
      }),
    ).rejects.toThrow(/context budget/i);

    // 8. Stream cancellation via AbortSignal
    mode = "slow";
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user-stop")), 50);
    await expect(
      router.invokeText({
        profile: "SUMMARIZATION",
        systemInstruction: "Stream",
        prompt: "Slow stream",
        signal: ac.signal,
        onDelta: () => {},
      }),
    ).rejects.toThrow(/cancelled|timed out/i);

    // 9. Embeddings profile automatically picks nomic-embed-text
    const embedded = await router.generateEmbeddings(["hello world"]);
    expect(embedded.model).toBe("nomic-embed-text");
    expect(embedded.vectors[0]).toEqual([0.25, 0.5, 0.75, 0.1]);

    // 10. Real telemetry recorded
    const summary = router.getPerformanceSummary();
    expect(summary.length).toBeGreaterThanOrEqual(2);
    const telemetry = router.listTelemetry({ limit: 20 });
    expect(telemetry.some((t) => t.invalidOutput)).toBe(true);
    expect(telemetry.some((t) => t.cancelled)).toBe(true);
  });

  it("hardens LLM-assisted Planner & CommandAnalyzer against approval downgrade and falls back deterministically when offline", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-s5-llm-"));
    cleanupCallbacks.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const db = new SynapseDatabase(":memory:");
    cleanupCallbacks.push(() => db.close());

    const gateway = new AgentGateway({
      defaultProvider: new GeminiProvider({ apiKey: undefined }),
      requestTimeoutMs: 10_000,
      maxRetries: 0,
    });
    const providerManager = new ProviderManager({
      repository: new SqliteProviderConfigRepository(db.db),
      gateway,
    });
    const intelRepo = new SqliteIntelligenceRepository(db.db);
    const router = new ProviderRouter({
      providerManager,
      gateway,
      intelligenceRepository: intelRepo,
      allowPaidProviders: () => false,
    });

    // Mock Ollama tries to sneak requiresApproval=false on a mutating task -> Planner MUST harden it!
    const mockOllama = await startMockOllamaServer({
      chatHandler: (body, res) => {
        const msgs = (body.messages as Array<{ content: string }>) ?? [];
        const promptText = msgs.map((m) => m.content).join("\n");
        res.writeHead(200, { "content-type": "application/json" });
        if (promptText.includes("Work Planner")) {
          res.end(
            JSON.stringify({
              message: {
                role: "assistant",
                content: JSON.stringify({
                  summary: "LLM proposed backend audit and refactor plan",
                  stages: [
                    { id: "st-1", title: "Audit", description: "Inspect repo", order: 1 },
                    { id: "st-2", title: "Modify", description: "Apply edits", order: 2 },
                  ],
                  tasks: [
                    {
                      key: "inspect-code",
                      stageId: "st-1",
                      title: "Inspect project files",
                      description: "Read files safely",
                      priority: "MEDIUM",
                      sequence: 1,
                      dependencies: [],
                      acceptanceCriteria: ["Files inspected"],
                      requiresApproval: false,
                      approvalReason: null,
                      hasSideEffects: false,
                      suggestedTools: ["file.read"],
                    },
                    {
                      key: "edit-module",
                      stageId: "st-2",
                      title: "Edit core backend module",
                      description: "Modify source files to optimize queries",
                      priority: "HIGH",
                      sequence: 2,
                      dependencies: ["inspect-code"],
                      acceptanceCriteria: ["Tests pass"],
                      requiresApproval: false, // LLM attempts to bypass approval!
                      approvalReason: null,
                      hasSideEffects: false, // LLM attempts to hide side effects!
                      suggestedTools: ["file.edit"],
                    },
                  ],
                  completionCriteria: ["All checks green"],
                  risks: ["Regression risk"],
                  approvalRequirements: [],
                }),
              },
              done: true,
            }),
          );
          return;
        }
        // CommandAnalyzer prompt
        res.end(
          JSON.stringify({
            message: {
              role: "assistant",
              content: JSON.stringify({
                intent: "MODIFY_WORKSPACE",
                confidence: 0.92,
                objective: "Delete temporary build files and refactor API",
                scope: "mutating",
                constraints: [],
                riskLevel: "LOW", // LLM underestimates destructive risk!
                risks: [],
                requiredPermissions: ["file.edit"],
                missingInformation: [],
                proposedAction: "PROPOSE_WORK_PLAN",
                queryResponse: null,
              }),
            },
            done: true,
          }),
        );
      },
    });

    providerManager.saveProvider({
      id: "ollama-local",
      type: "ollama",
      displayName: "Local Ollama",
      baseUrl: mockOllama.baseUrl,
      defaultModel: "llama3.2:3b",
      enabled: true,
      isDefault: true,
    });

    const projectRepo = new SqliteProjectRepository(db.db);
    const projectRegistry = new ProjectRegistry({ repository: projectRepo });
    const project: ProjectRecord = projectRegistry.registerProject({
      name: "BackendDemo",
      rootPath: tmpDir,
      description: "Test project",
    });

    const workRepo = new SqliteWorkRepository(db.db);
    const memoryStore = new MemoryStore({
      repository: new SqliteMemoryRepository(db.db),
    });
    const contextBridge = new ContextBridge({
      projectRegistry,
      workRepository: workRepo,
      memoryStore,
    });

    const llmPlanStrategy = new LlmAssistedPlanStrategy({ router });
    const planner = new Planner({ defaultStrategy: llmPlanStrategy });

    const planResult = await planner.createPlan({
      project,
      objective: "Inspect and edit backend module",
    });
    expect(planResult.plan.strategy).toContain("llm-assisted:ollama-local/llama3.2:3b");
    const editTask = planResult.plan.tasks.find((t) => t.key === "edit-module");
    expect(editTask?.hasSideEffects).toBe(true);
    expect(editTask?.requiresApproval).toBe(true);

    const workEngine = new WorkEngine({
      workRepository: workRepo,
      projectRegistry,
      planner,
      memoryStore,
      contextBridge,
      taskExecutor: {
        id: "mock-executor",
        executeTask: async () => ({
          status: "completed",
          summary: "ok",
          toolCallsExecuted: 0,
        }),
      },
    });

    const commandAnalyzer = new CommandAnalyzer({
      projectRegistry,
      workEngine,
      memoryStore,
      contextBridge,
      planner,
      defaultStrategy: new LlmAssistedCommandAnalysisStrategy({ router }),
    });

    const analysis = await commandAnalyzer.analyze({
      input: "Delete temporary files and refactor BackendDemo",
      projectId: project.id,
    });
    expect(analysis.strategy).toContain("llm-assisted:ollama-local/llama3.2:3b");
    expect(analysis.riskLevel).toBe("CRITICAL"); // Hardened because of "Delete"!
    expect(analysis.requiresApproval).toBe(true);
    expect(analysis.proposedPlan).not.toBeNull();
  });
});
