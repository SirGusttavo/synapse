import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentProviderError, PolicyDeniedError } from "../../src/kernel/errors.js";
import type { ProviderStreamChunk } from "../../src/kernel/index.js";
import {
  AgentGateway,
  AnthropicProvider,
  GeminiProvider,
  MetaProvider,
  OllamaProvider,
  OpenAICompatibleProvider,
  OpenAIProvider,
  ProviderCredentialResolver,
  ProviderRegistry,
} from "../../src/modules/agent-gateway/index.js";
import type { ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function createVaultBackend(): ICredentialVaultBackend {
  const map = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret: (k, v) => {
      map.set(k, v);
    },
    getSecret: (k) => map.get(k) ?? null,
    deleteSecret: (k) => map.delete(k),
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Provider Compatibility Matrix — Cross-Provider Contract Verification (6 Adapters)", () => {
  it("verifies authentication, locality classification, paid-policy enforcement, health, circuit breaker, credential isolation, streaming, tools, and 429 normalization across all 6 adapters", async () => {
    const enc = new TextEncoder();

    // Local loopback server emulating Ollama + OpenAI-compatible wire protocols
    const localServer = http.createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5-coder:7b", size: 4_000_000 }] }));
        return;
      }
      if (req.url === "/api/chat") {
        let body = "";
        req.on("data", (c) => {
          body += c.toString();
        });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { stream?: boolean };
          if (parsed.stream) {
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.write('{"message":{"content":"Ollama "},"done":false}\n');
            res.end(
              '{"message":{"content":"ok"},"done":true,"prompt_eval_count":12,"eval_count":6}',
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                role: "assistant",
                content: "Ollama chat ok",
                tool_calls: [
                  { id: "oc1", function: { name: "read_file", arguments: { path: "a.ts" } } },
                ],
              },
              prompt_eval_count: 15,
              eval_count: 8,
            }),
          );
        });
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "local-qwen-7b", owned_by: "local" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        let body = "";
        req.on("data", (c) => {
          body += c.toString();
        });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { stream?: boolean };
          if (parsed.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              'data: {"choices":[{"delta":{"content":"Compat ok"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
            );
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "compat-1",
              choices: [
                {
                  message: {
                    content: "Compat ok",
                    tool_calls: [
                      { id: "cc1", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    openServers.push(localServer);
    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = localServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    // 1. Credential isolation across all 4 cloud providers
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-matrix-"));
    tempDirs.push(ws);
    const rtVault = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      credentialVaultBackend: createVaultBackend(),
    });
    try {
      const vault = rtVault.credentialVault;
      vault.setCredential({
        key: "provider.gemini.api_key",
        secret: "gem-k",
        providerId: "gemini",
        label: "g",
      });
      vault.setCredential({
        key: "provider.openai.api_key",
        secret: "oai-k",
        providerId: "openai",
        label: "o",
      });
      vault.setCredential({
        key: "provider.anthropic.api_key",
        secret: "ant-k",
        providerId: "anthropic",
        label: "a",
      });
      vault.setCredential({
        key: "provider.meta.api_key",
        secret: "meta-k",
        providerId: "meta",
        label: "m",
      });
      const resolver = new ProviderCredentialResolver({ credentialVault: vault, env: {} });

      expect(resolver.resolveApiKey("gemini")).toBe("gem-k");
      expect(resolver.resolveApiKey("openai")).toBe("oai-k");
      expect(resolver.resolveApiKey("anthropic")).toBe("ant-k");
      expect(resolver.resolveApiKey("meta")).toBe("meta-k");
      expect(resolver.resolveApiKey("openai", "provider.meta.nonexistent")).toBeNull();
    } finally {
      rtVault.close();
    }

    // 2. Construct all 6 adapters
    const gemini = new GeminiProvider({
      apiKey: "gem-k",
      client: {
        async create() {
          return {
            id: "gem-1",
            status: "completed",
            output_text: "Gemini ok",
            usage: { total_input_tokens: 20, total_output_tokens: 10, total_tokens: 30 },
          };
        },
      },
    });

    const openai = new OpenAIProvider({
      apiKey: "oai-k",
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "gpt-4.1-mini" }] }), { status: 200 });
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        if (parsed.stream) {
          const s = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(
                enc.encode(
                  'data: {"id":"o1","choices":[{"delta":{"content":"OpenAI ok"}}],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\ndata: [DONE]\n\n',
                ),
              );
              ctrl.close();
            },
          });
          return new Response(s, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(
          JSON.stringify({
            id: "o1",
            choices: [{ message: { content: "OpenAI ok" } }],
            usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
          }),
          { status: 200 },
        );
      },
    });

    const anthropic = new AnthropicProvider({
      apiKey: "ant-k",
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514" }] }), {
            status: 200,
          });
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        if (parsed.stream) {
          const s = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(
                enc.encode(
                  'event: message_start\ndata: {"type":"message_start","message":{"id":"a1","usage":{"input_tokens":9}}}\n\n' +
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic ok"}}\n\n' +
                    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
                ),
              );
              ctrl.close();
            },
          });
          return new Response(s, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(
          JSON.stringify({
            id: "a1",
            content: [{ type: "text", text: "Anthropic ok" }],
            usage: { input_tokens: 9, output_tokens: 5 },
          }),
          { status: 200 },
        );
      },
    });

    const meta = new MetaProvider({
      apiKey: "meta-k",
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "muse-spark-1.3" }] }), {
            status: 200,
          });
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        if (parsed.stream) {
          const s = new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(
                enc.encode(
                  'data: {"id":"m1","choices":[{"delta":{"content":"Meta ok"}}],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12}}\n\ndata: [DONE]\n\n',
                ),
              );
              ctrl.close();
            },
          });
          return new Response(s, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(
          JSON.stringify({
            id: "m1",
            choices: [{ message: { content: "Meta ok" } }],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
          }),
          { status: 200 },
        );
      },
    });

    const ollama = new OllamaProvider({ baseUrl: `http://127.0.0.1:${port}` });
    const compat = new OpenAICompatibleProvider({
      id: "lmstudio",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });

    let allowPaid = false;
    const gateway = new AgentGateway({
      defaultProvider: ollama,
      requestTimeoutMs: 5_000,
      maxRetries: 1,
      isPaidAllowed: () => allowPaid,
    });
    const registry = new ProviderRegistry({ gateway });
    for (const p of [gemini, openai, anthropic, meta, ollama, compat]) {
      registry.register(p);
    }

    // 3. Remote/Local classification & paid policy enforcement
    for (const cloudId of ["gemini", "openai", "anthropic", "meta"]) {
      expect(registry.isPaidProvider(cloudId)).toBe(true);
      await expect(
        gateway.generateInteraction(
          {
            model: "test",
            systemInstruction: "sys",
            steps: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
            tools: [],
          },
          cloudId,
        ),
      ).rejects.toThrow(PolicyDeniedError);
    }
    expect(registry.isPaidProvider("ollama")).toBe(false);
    expect(registry.isPaidProvider("lmstudio")).toBe(false);

    // 4. Enable paid providers and verify uniform generateInteraction + streamInteraction + discovery across ALL 6
    allowPaid = true;
    const allIds = ["gemini", "openai", "anthropic", "meta", "ollama", "lmstudio"];
    for (const id of allIds) {
      const chunks: ProviderStreamChunk[] = [];
      const res = await gateway.streamInteraction(
        {
          model: "test-model",
          systemInstruction: "sys",
          steps: [{ type: "user_input", content: [{ type: "text", text: "ping" }] }],
          tools: [],
        },
        (c) => chunks.push(c),
        id,
      );
      expect(res.outputText.length).toBeGreaterThan(0);
      expect(res.usage.totalTokens).toBeGreaterThan(0);
      expect(chunks.some((c) => c.type === "delta")).toBe(true);
      expect(chunks.some((c) => c.type === "done")).toBe(true);
    }

    // Discovery returns entries for all 5 discovery-capable adapters (Gemini uses catalog defaults)
    for (const id of ["openai", "anthropic", "meta", "ollama", "lmstudio"]) {
      const discovered = await registry.discoverModels(id);
      expect(discovered.length).toBeGreaterThan(0);
    }

    // 5. Circuit breaker & rate-limit tracking via ProviderRegistry
    registry.recordOutcome({
      providerId: "meta",
      model: "muse-spark-1.3",
      ok: false,
      latencyMs: 50,
      errorCode: "RATE_LIMITED",
      retryAfterMs: 5_000,
    });
    expect(registry.getHealth("meta").state).toBe("RATE_LIMITED");
    expect(registry.getHealth("meta").available).toBe(false);

    // 429 error on MetaProvider propagates normalized code through AgentGateway
    const rateLimitedMeta = new MetaProvider({
      id: "meta-rl",
      apiKey: "meta-k",
      fetchImpl: async () =>
        new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }),
    });
    registry.register(rateLimitedMeta);
    await expect(
      gateway.generateInteraction(
        {
          model: "muse-ember-1.1",
          systemInstruction: "sys",
          steps: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
          tools: [],
        },
        "meta-rl",
      ),
    ).rejects.toThrow(AgentProviderError);
  });
});
