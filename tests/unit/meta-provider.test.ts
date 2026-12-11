import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentProviderError, PolicyDeniedError, ValidationError } from "../../src/kernel/errors.js";
import type { ProviderStreamChunk } from "../../src/kernel/index.js";
import {
  AgentGateway,
  DEFAULT_META_BASE_URL,
  type IAgentProvider,
  MetaProvider,
  ProviderCredentialResolver,
  type ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import type { ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createInMemoryVaultBackend(): ICredentialVaultBackend {
  const store = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret: (key, value) => {
      store.set(key, value);
    },
    getSecret: (key) => store.get(key) ?? null,
    deleteSecret: (key) => store.delete(key),
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Meta Model API (Muse) — Provider Adapter Unit, Contract & Security Tests", () => {
  it("enforces HTTPS on remote custom baseUrls and authenticates via CredentialVault with strict credentialRef isolation", () => {
    expect(DEFAULT_META_BASE_URL).toBe("https://api.meta.ai");

    expect(
      () =>
        new MetaProvider({
          baseUrl: "http://remote-meta-proxy.example.com",
          allowRemote: true,
        }),
    ).toThrow(ValidationError);

    const ws = makeTempDir("synapse-meta-vault-");
    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      credentialVaultBackend: createInMemoryVaultBackend(),
    });
    try {
      const vault = rt.credentialVault;
      vault.setCredential({
        key: "provider.meta.api_key",
        secret: "meta-default-secret-1234",
        providerId: "meta",
        label: "Meta Default",
      });
      vault.setCredential({
        key: "provider.meta.team_b",
        secret: "meta-team-b-secret-5678",
        providerId: "meta-b",
        label: "Meta Team B",
      });

      const resolver = new ProviderCredentialResolver({
        credentialVault: vault,
        env: { META_MODEL_API_KEY: "meta-env-secret-9999" },
      });

      expect(resolver.resolveApiKey("meta")).toBe("meta-default-secret-1234");
      expect(resolver.resolveApiKey("meta", "provider.meta.team_b")).toBe(
        "meta-team-b-secret-5678",
      );
      // Strict isolation: explicit missing credentialRef MUST NOT fall back to default vault key or env
      expect(resolver.resolveApiKey("meta", "provider.meta.missing")).toBeNull();
    } finally {
      rt.close();
    }
  });

  it("handles real loopback HTTP contract: /v1/models discovery (disabling contributor variants), chat, tools, SSE streaming, 429 Retry-After, timeout & cancellation", async () => {
    let callCount = 0;
    const server = http.createServer((req, res) => {
      const authHeader = req.headers.authorization;
      if (authHeader !== "Bearer meta-test-key-secret-token") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "Invalid key meta-test-key-secret-token" },
          }),
        );
        return;
      }

      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "muse-wonder-1.0", context_length: 1_048_576 },
              { id: "muse-spark-1.3", context_length: 1_048_576 },
              { id: "muse-spark-1.3-contributor", context_length: 1_048_576 },
              { id: "muse-ember-1.1", context_length: 1_048_576 },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk.toString();
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as {
            model?: string;
            stream?: boolean;
            tools?: unknown[];
          };
          callCount += 1;

          if (body.model === "trigger-429") {
            res.writeHead(429, {
              "content-type": "application/json",
              "retry-after": "2",
            });
            res.end(JSON.stringify({ error: { message: "Rate limit reached" } }));
            return;
          }

          if (body.model === "trigger-slow") {
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "slow", choices: [] }));
              }
            }, 500);
            return;
          }

          if (body.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write('data: {"id":"meta-s1","choices":[{"delta":{"content":"Muse "}}]}\n\n');
            res.write(
              'data: {"id":"meta-s1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc-1","function":{"name":"synapse_file_read","arguments":"{\\"path\\":\\""}}]}}]}\n\n',
            );
            res.write(
              'data: {"id":"meta-s1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"README.md\\"}"}}]}}]}\n\n',
            );
            // Final line without trailing newline to verify buffer flush + usage
            res.end(
              'data: {"id":"meta-s1","choices":[{"delta":{"content":"ready"},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":42,"completion_tokens":18,"total_tokens":60}}',
            );
            return;
          }

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `meta-c-${callCount}`,
              choices: [
                {
                  finish_reason: body.tools?.length ? "tool_calls" : "stop",
                  message: {
                    role: "assistant",
                    content: "Verified Muse Wonder response.",
                    tool_calls: body.tools?.length
                      ? [
                          {
                            id: "call-1",
                            type: "function",
                            function: {
                              name: "synapse_git_status",
                              arguments: "{}",
                            },
                          },
                        ]
                      : undefined,
                  },
                },
              ],
              usage: {
                prompt_tokens: 120,
                completion_tokens: 35,
                total_tokens: 155,
                completion_tokens_details: { reasoning_tokens: 12 },
              },
            }),
          );
        });
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const provider = new MetaProvider({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "meta-test-key-secret-token",
      timeoutMs: 250,
    });

    // 1. Health & Discovery
    const health = await provider.checkHealth();
    expect(health.state).toBe("HEALTHY");
    expect(health.available).toBe(true);
    expect(health.modelsCount).toBe(4);

    const models = await provider.listAvailableModels();
    const wonder = models.find((m) => m.id === "muse-wonder-1.0");
    const contributor = models.find((m) => m.id === "muse-spark-1.3-contributor");
    const ember = models.find((m) => m.id === "muse-ember-1.1");
    expect(wonder?.enabled).toBe(true);
    expect(wonder?.qualityTier).toBe("FRONTIER");
    expect(wonder?.capabilities.contextWindowTokens).toBe(1_048_576);
    expect(wonder?.capabilities.supportsReasoning).toBe(true);
    // Contributor variant MUST be disabled by default to prevent accidental training opt-in
    expect(contributor?.enabled).toBe(false);
    expect(ember?.capabilities.maxOutputTokens).toBe(524_288);
    expect(ember?.capabilities.supportsReasoning).toBe(false);

    // 2. Non-streaming chat + tool calling + reasoning token usage
    const turn = await provider.generateInteraction({
      model: "muse-wonder-1.0",
      systemInstruction: "Be concise.",
      steps: [{ type: "user_input", content: [{ type: "text", text: "Check git" }] }],
      tools: [
        {
          type: "function",
          name: "synapse_git_status",
          internalName: "git.status",
          description: "Git status",
          parameters: { type: "object", properties: {} },
        },
      ],
    });
    expect(turn.status).toBe("requires_action");
    expect(turn.outputText).toBe("Verified Muse Wonder response.");
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.usage).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      thoughtTokens: 12,
      totalTokens: 155,
    });

    // 3. SSE streaming + chunked tool-call reconstruction + usage + trailing flush
    const chunks: ProviderStreamChunk[] = [];
    const streamed = await provider.streamInteraction(
      {
        model: "muse-spark-1.3",
        systemInstruction: "Read file",
        steps: [{ type: "user_input", content: [{ type: "text", text: "Read README" }] }],
        tools: [
          {
            type: "function",
            name: "synapse_file_read",
            internalName: "file.read",
            description: "Read file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
      },
      (c) => chunks.push(c),
    );
    expect(streamed.outputText).toBe("Muse ready");
    expect(streamed.toolCalls).toEqual([
      { callId: "tc-1", apiFunctionName: "synapse_file_read", rawArguments: { path: "README.md" } },
    ]);
    expect(streamed.usage.totalTokens).toBe(60);
    expect(chunks.some((c) => c.type === "tool_call")).toBe(true);
    expect(chunks.some((c) => c.type === "done")).toBe(true);

    // 4. Rate limit 429 + Retry-After normalization
    try {
      await provider.generateInteraction({
        model: "trigger-429",
        systemInstruction: "sys",
        steps: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
        tools: [],
      });
      expect.unreachable("Should have thrown 429");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProviderError);
      const details = (err as AgentProviderError).details;
      expect(details?.normalizedCode).toBe("RATE_LIMITED");
      expect(details?.retryable).toBe(true);
      expect(details?.retryAfterMs).toBe(2_000);
    }

    // 5. Timeout & explicit caller cancellation
    await expect(
      provider.generateInteraction({
        model: "trigger-slow",
        systemInstruction: "sys",
        steps: [{ type: "user_input", content: [{ type: "text", text: "slow" }] }],
        tools: [],
      }),
    ).rejects.toThrow(AgentProviderError);

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      provider.generateInteraction({
        model: "muse-ember-1.1",
        systemInstruction: "sys",
        steps: [{ type: "user_input", content: [{ type: "text", text: "cancel" }] }],
        tools: [],
        signal: abortCtrl.signal,
      }),
    ).rejects.toThrow(AgentProviderError);

    // 6. Auth failure redaction (never echoes Bearer token verbatim)
    const badAuth = new MetaProvider({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-wrong-secret-key-9999999999999999",
    });
    try {
      await badAuth.generateInteraction({
        model: "muse-ember-1.1",
        systemInstruction: "sys",
        steps: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
        tools: [],
      });
      expect.unreachable("Should have thrown 401");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentProviderError);
      expect((err as AgentProviderError).details?.normalizedCode).toBe("AUTH_FAILED");
      expect((err as AgentProviderError).message).not.toContain(
        "sk-wrong-secret-key-9999999999999999",
      );
    }
  });

  it("enforces allowPaidProviders=false, executes fallback cleanly, and tracks resource accounting in SynapseRuntime", async () => {
    const workspaceDir = makeTempDir("synapse-meta-rt-");
    const runtime = SynapseRuntime.create({
      workspaceDir,
      inMemoryDb: true,
      credentialVaultBackend: createInMemoryVaultBackend(),
    });
    try {
      // Built-in Meta provider & Muse catalog entries exist out-of-the-box
      expect(runtime.providerRegistry.get("meta")).not.toBeNull();
      expect(runtime.modelCatalog.getModel("meta", "muse-wonder-1.0")).not.toBeNull();
      expect(runtime.modelCatalog.getModel("meta", "muse-spark-1.3")).not.toBeNull();
      expect(runtime.modelCatalog.getModel("meta", "muse-ember-1.1")).not.toBeNull();

      // Store key in Vault and confirm allowPaidProviders=false still blocks execution
      runtime.credentialVault.setCredential({
        key: "provider.meta.api_key",
        secret: "meta-vault-key-test",
        providerId: "meta",
        label: "Meta Key",
      });
      expect(runtime.providerRegistry.get("meta")?.isConfigured()).toBe(true);

      await expect(
        runtime.aiExecutionEngine.execute({
          profile: "COMPLEX_PLANNING",
          routingMode: "MANUAL",
          manualProviderId: "meta",
          manualModelId: "muse-wonder-1.0",
          systemInstruction: "sys",
          prompt: "hello",
        }),
      ).rejects.toThrow(PolicyDeniedError);

      // Enable paid providers explicitly + register a controlled Meta mock + local fallback
      runtime.resourceManager.updateLimits({ allowPaidProviders: true });
      const failingMeta = new MetaProvider({
        apiKey: "meta-test-key",
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: "overloaded" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          }),
      });
      const localFallback: IAgentProvider = {
        id: "ollama",
        displayName: "Local Ollama Fallback",
        metadata: {
          id: "ollama",
          displayName: "Local Ollama Fallback",
          locality: "local",
          costClass: "free",
          capabilities: {
            supportsToolCalling: true,
            supportsStreaming: true,
            supportsReasoningState: false,
            maxContextTokens: 64_000,
          },
        },
        isConfigured: () => true,
        async generateInteraction(): Promise<ProviderTurnResponse> {
          return {
            interactionId: "fb-1",
            status: "completed",
            outputText: "Recovered via local fallback.",
            toolCalls: [],
            outputSteps: [],
            usage: { inputTokens: 30, outputTokens: 15, thoughtTokens: 0, totalTokens: 45 },
          };
        },
      };
      runtime.providerRegistry.register(failingMeta);
      runtime.providerRegistry.register(localFallback);

      const gateway = new AgentGateway({
        defaultProvider: failingMeta,
        requestTimeoutMs: 5_000,
        maxRetries: 0,
      });
      await expect(
        gateway.generateInteraction({
          model: "muse-wonder-1.0",
          systemInstruction: "sys",
          steps: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
          tools: [],
        }),
      ).rejects.toThrow(PolicyDeniedError);

      // With paid enabled on runtime, PREFERRED_PROVIDER(meta) falls back to local ollama when Meta returns 503
      const result = await runtime.aiExecutionEngine.execute({
        profile: "SUMMARIZATION",
        routingMode: "PREFERRED_PROVIDER",
        preferredProviderId: "meta",
        systemInstruction: "sys",
        prompt: "summarize",
      });
      expect(result.fallbackUsed).toBe(true);
      expect(result.providerId).toBe("ollama");
      expect(result.accounting.status).toBe("FALLBACK_SUCCEEDED");
      expect(result.accounting.costStatus).toBe("FREE_LOCAL");
    } finally {
      runtime.close();
    }
  });

  it.skipIf(!process.env.SYNAPSE_LIVE_META_TEST || !process.env.META_MODEL_API_KEY)(
    "OPT-IN LIVE META MODEL API TEST: connects to real https://api.meta.ai/v1 when explicitly authorized",
    async () => {
      const provider = new MetaProvider({
        apiKey: process.env.META_MODEL_API_KEY,
      });
      const health = await provider.checkHealth();
      expect(health.available).toBe(true);
      const models = await provider.listAvailableModels();
      expect(models.length).toBeGreaterThan(0);
    },
  );
});
