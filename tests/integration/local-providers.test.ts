import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AgentProviderError, ValidationError } from "../../src/kernel/errors.js";
import {
  AgentGateway,
  GeminiProvider,
  OllamaProvider,
  type OpenAICompatibleProvider,
  ProviderManager,
} from "../../src/modules/agent-gateway/index.js";
import { CredentialVault, type ICredentialVaultBackend } from "../../src/modules/security/index.js";
import {
  SqliteCredentialMetadataRepository,
  SqliteProviderConfigRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const servers: http.Server[] = [];

async function startLocalServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

function createMockVaultBackend(): ICredentialVaultBackend {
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

describe("Integration — Local AI Providers (Ollama & OpenAI-Compatible) & ProviderManager", () => {
  it("discovers Ollama models, inspects verified capabilities, executes tool calling, and handles unavailability", async () => {
    const ollamaUrl = await startLocalServer((req, body, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/tags" && req.method === "GET") {
        res.end(
          JSON.stringify({
            models: [
              {
                name: "qwen2.5-coder:7b",
                size: 4_500_000_000,
                details: { family: "qwen2", parameter_size: "7B" },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/show" && req.method === "POST") {
        res.end(
          JSON.stringify({
            capabilities: ["completion", "tools"],
            model_info: { "qwen2.context_length": 32768 },
          }),
        );
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        const parsed = JSON.parse(body) as { model: string };
        res.end(
          JSON.stringify({
            model: parsed.model,
            done: true,
            prompt_eval_count: 42,
            eval_count: 18,
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "oll-1",
                  function: {
                    name: "file__read",
                    arguments: { path: "README.md" },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });

    const provider = new OllamaProvider({ baseUrl: ollamaUrl, timeoutMs: 5_000 });
    const health = await provider.checkHealth();
    expect(health.available).toBe(true);
    expect(health.modelsCount).toBe(1);

    const models = await provider.listModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe("qwen2.5-coder:7b");
    expect(models[0]?.capabilities.verified).toBe(true);
    expect(models[0]?.capabilities.toolCalling).toBe(true);
    expect(models[0]?.capabilities.contextWindow).toBe(32768);
    expect(models[0]?.capabilities.multimodal).toBe(false);

    const turn = await provider.generateInteraction({
      model: "qwen2.5-coder:7b",
      systemInstruction: "Be concise.",
      steps: [{ type: "user_input", content: [{ type: "text", text: "Read README.md" }] }],
      tools: [
        {
          type: "function",
          name: "file__read",
          internalName: "file.read",
          description: "Reads a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    });

    expect(turn.status).toBe("requires_action");
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0]?.apiFunctionName).toBe("file__read");
    expect(turn.toolCalls[0]?.rawArguments).toEqual({ path: "README.md" });
    expect(turn.usage.totalTokens).toBe(60);

    // Offline endpoint reports unavailable honestly without silent fallback
    const offline = new OllamaProvider({ baseUrl: "http://127.0.0.1:1", timeoutMs: 1_000 });
    const offlineHealth = await offline.checkHealth();
    expect(offlineHealth.available).toBe(false);
    expect(offlineHealth.error).not.toBeNull();
  });

  it("connects OpenAI-compatible local server using CredentialVault secret and blocks accidental remote URLs", async () => {
    let seenAuthHeader: string | undefined;
    const oaiUrl = await startLocalServer((req, _body, res) => {
      seenAuthHeader = req.headers.authorization;
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/models" && req.method === "GET") {
        res.end(JSON.stringify({ data: [{ id: "local-llama-3", owned_by: "local" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        res.end(
          JSON.stringify({
            id: "chatcmpl-1",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "Local OpenAI-compatible response OK.",
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const db = new SynapseDatabase(":memory:");
    try {
      const vault = new CredentialVault({
        backend: createMockVaultBackend(),
        metadataRepository: new SqliteCredentialMetadataRepository(db.db),
      });
      vault.setCredential({
        key: "local-oai-token",
        secret: "local-secret-token-xyz",
        providerId: "lm-studio",
      });

      const gateway = new AgentGateway({
        defaultProvider: new GeminiProvider({ apiKey: undefined }),
        requestTimeoutMs: 10_000,
        maxRetries: 0,
      });
      const manager = new ProviderManager({
        repository: new SqliteProviderConfigRepository(db.db),
        gateway,
        credentialVault: vault,
      });

      // Remote URL without explicit allowRemote is rejected
      expect(() =>
        manager.saveProvider({
          id: "remote-blocked",
          type: "openai-compatible",
          displayName: "Remote",
          baseUrl: "https://api.example.com/v1",
        }),
      ).toThrow(ValidationError);

      manager.saveProvider({
        id: "lm-studio",
        type: "openai-compatible",
        displayName: "LM Studio Local",
        baseUrl: oaiUrl,
        defaultModel: "local-llama-3",
        credentialRef: "local-oai-token",
      });

      const health = await manager.testProvider("lm-studio");
      expect(health.available).toBe(true);
      expect(seenAuthHeader).toBe("Bearer local-secret-token-xyz");

      const models = await manager.listModels("lm-studio");
      expect(models[0]?.id).toBe("local-llama-3");
      // Honest unverified metadata (contextWindow is null, not fabricated!)
      expect(models[0]?.capabilities.verified).toBe(false);
      expect(models[0]?.capabilities.contextWindow).toBeNull();

      const liveAdapter = gateway.getProvider("lm-studio") as OpenAICompatibleProvider;
      const resp = await liveAdapter.generateInteraction({
        model: "local-llama-3",
        systemInstruction: "",
        steps: [{ type: "user_input", content: [{ type: "text", text: "Hello" }] }],
        tools: [],
      });
      expect(resp.outputText).toBe("Local OpenAI-compatible response OK.");

      // Setting default persists and removing works cleanly
      const def = manager.setDefaultProvider("lm-studio", "local-llama-3");
      expect(def.isDefault).toBe(true);
      expect(manager.removeProvider("lm-studio")).toBe(true);

      // Aborted signal fails cleanly with AgentProviderError
      const ac = new AbortController();
      ac.abort();
      await expect(
        liveAdapter.generateInteraction({
          model: "local-llama-3",
          systemInstruction: "",
          steps: [],
          tools: [],
          signal: ac.signal,
        }),
      ).rejects.toThrow(AgentProviderError);
    } finally {
      db.close();
    }
  });
});
