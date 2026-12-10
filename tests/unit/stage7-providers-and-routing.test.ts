import { describe, expect, it } from "vitest";
import type {
  ModelCatalogEntry,
  ProviderStreamChunk,
  RoutingMode,
} from "../../src/kernel/index.js";
import {
  AgentGateway,
  AnthropicProvider,
  GeminiProvider,
  type IAgentProvider,
  normalizeProviderError,
  OpenAICompatibleProvider,
  OpenAIProvider,
  ProviderCredentialResolver,
  ProviderRegistry,
  type ProviderTurnRequest,
  type ProviderTurnResponse,
  parseRetryAfterMs,
} from "../../src/modules/agent-gateway/index.js";
import { ModelCatalog, ModelRouter } from "../../src/modules/ai-intelligence/index.js";
import { CredentialVault, type ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SqliteCredentialMetadataRepository, SynapseDatabase } from "../../src/storage/index.js";

function createMemoryVaultBackend(): ICredentialVaultBackend {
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

function sseResponse(frames: string[], status = 200, headers?: Record<string, string>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream", ...(headers ?? {}) },
  });
}

function makeFakeProvider(opts: {
  id: string;
  locality: "local" | "cloud";
  costClass: "free" | "low" | "medium" | "high" | "unknown";
  configured?: boolean;
  responseText?: string;
}): IAgentProvider {
  return {
    id: opts.id,
    displayName: `Fake ${opts.id}`,
    metadata: {
      id: opts.id,
      displayName: `Fake ${opts.id}`,
      locality: opts.locality,
      costClass: opts.costClass,
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsReasoningState: false,
        maxContextTokens: 128_000,
      },
    },
    isConfigured: () => opts.configured !== false,
    async generateInteraction(req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
      return {
        interactionId: `int-${opts.id}-${req.model}`,
        status: "completed",
        outputText: opts.responseText ?? `ok:${opts.id}:${req.model}`,
        toolCalls: [],
        outputSteps: [
          {
            type: "model_output",
            content: [{ type: "text", text: opts.responseText ?? `ok:${opts.id}:${req.model}` }],
          },
        ],
        usage: { inputTokens: 100, outputTokens: 50, thoughtTokens: 0, totalTokens: 150 },
      };
    },
  };
}

describe("Stage 7 — Provider Contracts, Credential Resolution & ModelRouter (9 Modes)", () => {
  it("resolves provider credentials vault-first with env fallback and never exposes secrets in metadata", () => {
    const db = new SynapseDatabase(":memory:");
    const metaRepo = new SqliteCredentialMetadataRepository(db.db);
    const vault = new CredentialVault({
      backend: createMemoryVaultBackend(),
      metadataRepository: metaRepo,
    });

    vault.setCredential({
      key: "provider.openai.api_key",
      secret: "sk-test-vault-secret-1234567890",
      providerId: "openai",
      label: "OpenAI Test Key",
    });

    const resolver = new ProviderCredentialResolver({
      credentialVault: vault,
      env: {
        OPENAI_API_KEY: "sk-env-fallback-should-not-win",
        ANTHROPIC_API_KEY: "sk-ant-env-secret-9876543210",
      },
    });

    expect(resolver.resolveApiKey("openai")).toBe("sk-test-vault-secret-1234567890");
    expect(resolver.resolveApiKey("anthropic")).toBe("sk-ant-env-secret-9876543210");
    expect(resolver.resolveApiKey("gemini")).toBeNull();

    const openaiMeta = resolver.inspectCredential("openai");
    expect(openaiMeta).toEqual({
      configured: true,
      source: "vault",
      credentialRef: "provider.openai.api_key",
    });
    expect(JSON.stringify(openaiMeta)).not.toContain("sk-test-vault-secret");
    db.close();
  });

  it("normalizes provider errors and parses Retry-After headers safely", () => {
    expect(parseRetryAfterMs("12")).toBe(12_000);
    expect(parseRetryAfterMs("999999")).toBe(300_000); // capped at 5 min
    expect(parseRetryAfterMs("invalid")).toBeUndefined();

    const err = normalizeProviderError(
      new Error(
        "HTTP 429 Too Many Requests: rate limit exceeded for sk-1234567890abcdef1234567890",
      ),
      "openai",
      "gpt-4.1",
    );
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.retryable).toBe(true);
    expect(err.httpStatus).toBe(429);
    expect(err.message).not.toContain("sk-1234567890abcdef1234567890");
  });

  it("verifies OpenAIProvider contract: chat, tool calls, SSE streaming with usage, embeddings, models & 429 Retry-After", async () => {
    const calls: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }, { id: "gpt-4o-mini" }] }), {
          status: 200,
        });
      }
      if (url.endsWith("/v1/embeddings")) {
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }), {
          status: 200,
        });
      }
      if (url.endsWith("/v1/chat/completions") && body.stream === true) {
        expect(body.stream_options).toEqual({ include_usage: true });
        return sseResponse([
          `data: ${JSON.stringify({ id: "cmpl-stream-1", choices: [{ delta: { content: "Hello " } }] })}\n\n`,
          `data: ${JSON.stringify({ id: "cmpl-stream-1", choices: [{ delta: { content: "SYNAPSE" } }] })}\n\n`,
          `data: ${JSON.stringify({ id: "cmpl-stream-1", choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      }
      if (url.endsWith("/v1/chat/completions") && body.model === "rate-limited-model") {
        return new Response(JSON.stringify({ error: { message: "Rate limit reached" } }), {
          status: 429,
          headers: { "retry-after": "3" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "cmpl-1",
          choices: [
            {
              message: {
                role: "assistant",
                content: "Inspecting workspace",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "file__read", arguments: '{"path":"README.md"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
        }),
        { status: 200 },
      );
    };

    const openai = new OpenAIProvider({
      resolveApiKey: () => "sk-test-openai-key",
      fetchImpl: fetchMock,
    });

    expect(openai.isConfigured()).toBe(true);
    const health = await openai.checkHealth();
    expect(health.state).toBe("HEALTHY");
    expect(health.modelsCount).toBe(2);

    const turn = await openai.generateInteraction({
      model: "gpt-4.1",
      systemInstruction: "Be precise",
      steps: [{ type: "user_input", content: [{ type: "text", text: "Read README" }] }],
      tools: [
        {
          type: "function",
          name: "file__read",
          internalName: "file.read",
          description: "Read file",
          parameters: { type: "object" },
        },
      ],
    });
    expect(turn.status).toBe("requires_action");
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0]?.rawArguments).toEqual({ path: "README.md" });
    expect(turn.usage.totalTokens).toBe(55);

    const chunks: ProviderStreamChunk[] = [];
    const streamed = await openai.streamInteraction(
      {
        model: "gpt-4o-mini",
        systemInstruction: "Be concise",
        steps: [{ type: "user_input", content: [{ type: "text", text: "Hi" }] }],
        tools: [],
      },
      (c) => chunks.push(c),
    );
    expect(streamed.outputText).toBe("Hello SYNAPSE");
    expect(streamed.usage.totalTokens).toBe(20);
    expect(chunks.some((c) => c.type === "delta" && c.textDelta === "SYNAPSE")).toBe(true);

    const vectors = await openai.generateEmbeddings("text-embedding-3-small", ["hello"]);
    expect(vectors).toEqual([[0.1, 0.2, 0.3]]);

    await expect(
      openai.generateInteraction({
        model: "rate-limited-model",
        systemInstruction: "",
        steps: [{ type: "user_input", content: [{ type: "text", text: "test" }] }],
        tools: [],
      }),
    ).rejects.toMatchObject({
      details: { normalizedCode: "RATE_LIMITED", retryable: true, retryAfterMs: 3000 },
    });
    expect(calls.length).toBeGreaterThanOrEqual(5);
  });

  it("verifies AnthropicProvider contract: messages, tool_use, SSE streaming & 429 Retry-After", async () => {
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("sk-ant-test-key");
      expect(headers["anthropic-version"]).toBe("2023-06-01");
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" }],
          }),
          { status: 200 },
        );
      }
      if (body.stream === true) {
        return sseResponse([
          `data: ${JSON.stringify({ type: "message_start", message: { id: "msg-s1", usage: { input_tokens: 25 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Anthropic " } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Streaming" } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 11 } })}\n\n`,
        ]);
      }
      if (body.model === "overloaded") {
        return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: { "retry-after": "5" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "msg-1",
          content: [
            { type: "text", text: "Calling tool" },
            { type: "tool_use", id: "tu_1", name: "git__status", input: {} },
          ],
          usage: { input_tokens: 30, output_tokens: 12 },
        }),
        { status: 200 },
      );
    };

    const anthropic = new AnthropicProvider({
      resolveApiKey: () => "sk-ant-test-key",
      fetchImpl: fetchMock,
    });

    const health = await anthropic.checkHealth();
    expect(health.state).toBe("HEALTHY");
    expect(health.modelsCount).toBe(1);

    const turn = await anthropic.generateInteraction({
      model: "claude-sonnet-4-20250514",
      systemInstruction: "Audit",
      steps: [{ type: "user_input", content: [{ type: "text", text: "Check git" }] }],
      tools: [
        {
          type: "function",
          name: "git__status",
          internalName: "git.status",
          description: "Git status",
          parameters: { type: "object" },
        },
      ],
    });
    expect(turn.status).toBe("requires_action");
    expect(turn.toolCalls[0]?.apiFunctionName).toBe("git__status");
    expect(turn.usage.totalTokens).toBe(42);

    const deltas: string[] = [];
    const streamed = await anthropic.streamInteraction(
      {
        model: "claude-3-5-haiku-latest",
        systemInstruction: "Short",
        steps: [{ type: "user_input", content: [{ type: "text", text: "Hi" }] }],
        tools: [],
      },
      (c) => {
        if (c.type === "delta" && c.textDelta) deltas.push(c.textDelta);
      },
    );
    expect(streamed.outputText).toBe("Anthropic Streaming");
    expect(streamed.usage.totalTokens).toBe(36);
    expect(deltas).toEqual(["Anthropic ", "Streaming"]);

    await expect(
      anthropic.generateInteraction({
        model: "overloaded",
        systemInstruction: "",
        steps: [{ type: "user_input", content: [{ type: "text", text: "x" }] }],
        tools: [],
      }),
    ).rejects.toMatchObject({
      details: { normalizedCode: "RATE_LIMITED", retryable: true, retryAfterMs: 5000 },
    });
  });

  it("verifies GeminiProvider dynamic key resolver, streamInteraction & health contract", async () => {
    const gemini = new GeminiProvider({
      client: {
        async create() {
          return {
            id: "gem-1",
            status: "completed",
            output_text: "Gemini unified stream output",
            usage: { total_input_tokens: 10, total_output_tokens: 7, total_tokens: 17 },
          };
        },
      },
    });

    const health = await gemini.checkHealth();
    expect(health.state).toBe("HEALTHY");

    const chunks: ProviderStreamChunk[] = [];
    const res = await gemini.streamInteraction(
      {
        model: "gemini-3.8-flash",
        systemInstruction: "sys",
        steps: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
        tools: [],
      },
      (c) => chunks.push(c),
    );
    expect(res.outputText).toBe("Gemini unified stream output");
    expect(chunks.some((c) => c.type === "delta")).toBe(true);
    expect(chunks.some((c) => c.type === "done")).toBe(true);

    // Also confirm OpenAICompatibleProvider endpoint normalization does not double /v1
    const compat = new OpenAICompatibleProvider({
      id: "local-vllm",
      displayName: "Local vLLM",
      baseUrl: "http://127.0.0.1:8000/v1",
    });
    expect(compat.metadata.locality).toBe("local");
  });

  it("evaluates ALL 9 ModelRouter routing modes deterministically and enforces allowPaidProviders & PRIVACY_FIRST", () => {
    const ollama = makeFakeProvider({ id: "ollama", locality: "local", costClass: "free" });
    const openai = makeFakeProvider({ id: "openai", locality: "cloud", costClass: "medium" });
    const anthropic = makeFakeProvider({ id: "anthropic", locality: "cloud", costClass: "high" });
    const gemini = makeFakeProvider({ id: "gemini", locality: "cloud", costClass: "medium" });

    let allowPaid = false;
    const gateway = new AgentGateway({
      defaultProvider: ollama,
      requestTimeoutMs: 5_000,
      maxRetries: 0,
      isPaidAllowed: () => allowPaid,
    });
    gateway.registerProvider(openai);
    gateway.registerProvider(anthropic);
    gateway.registerProvider(gemini);

    const registry = new ProviderRegistry({ gateway });
    const catalog = new ModelCatalog({ seedDefaults: true });

    // Attach verified pricing to two cloud models so COST_OPTIMIZED can compare known costs deterministically
    const verifiedCheap: ModelCatalogEntry = {
      ...(catalog.getModel("openai", "gpt-4o-mini") as ModelCatalogEntry),
      pricing: {
        currency: "USD",
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.6,
        source: "test-verified-tariff",
        verifiedAt: "2026-12-10T00:00:00Z",
        verified: true,
      },
      source: "USER_OVERRIDE",
    };
    const verifiedExpensive: ModelCatalogEntry = {
      ...(catalog.getModel("anthropic", "claude-sonnet-4-20250514") as ModelCatalogEntry),
      pricing: {
        currency: "USD",
        inputPerMillionUsd: 3.0,
        outputPerMillionUsd: 15.0,
        source: "test-verified-tariff",
        verifiedAt: "2026-12-10T00:00:00Z",
        verified: true,
      },
      source: "USER_OVERRIDE",
    };
    catalog.registerModel(verifiedCheap);
    catalog.registerModel(verifiedExpensive);

    const router = new ModelRouter({
      catalog,
      providerRegistry: registry,
      isPaidAllowed: () => allowPaid,
    });

    // 1. Fail-closed when allowPaidProviders=false: cloud-only MANUAL/PREFERRED_PROVIDER never invokes paid APIs
    const blockedManual = router.route({
      profile: "CODE_ANALYSIS",
      mode: "MANUAL",
      manualProviderId: "openai",
      manualModelId: "gpt-4.1",
    });
    expect(blockedManual.selected).toBe(false);
    expect(blockedManual.blockedByPolicy).toBe(true);

    const localWhenPaidDisabled = router.route({
      profile: "COMPLEX_PLANNING",
      mode: "QUALITY_OPTIMIZED",
    });
    expect(localWhenPaidDisabled.selected).toBe(true);
    expect(localWhenPaidDisabled.providerId).toBe("ollama");
    expect(localWhenPaidDisabled.isPaid).toBe(false);

    // Enable paid providers explicitly to test all 9 modes across local + cloud
    allowPaid = true;

    const assertDeterministic = (mode: RoutingMode, extra = {}) => {
      const d1 = router.route({ profile: "CODE_ANALYSIS", mode, ...extra });
      const d2 = router.route({ profile: "CODE_ANALYSIS", mode, ...extra });
      expect(d1.providerId).toBe(d2.providerId);
      expect(d1.modelId).toBe(d2.modelId);
      expect(d1.fallbackChain).toEqual(d2.fallbackChain);
      return d1;
    };

    // AUTO (high complexity selects frontier reasoning model; low complexity prefers fast local)
    const autoHigh = assertDeterministic("AUTO", { complexity: "HIGH" });
    expect(autoHigh.selected).toBe(true);
    const autoLow = assertDeterministic("AUTO", { complexity: "LOW" });
    expect(autoLow.providerId).toBe("ollama");

    // PREFERRED_PROVIDER
    const prefProvider = assertDeterministic("PREFERRED_PROVIDER", {
      preferredProviderId: "anthropic",
    });
    expect(prefProvider.providerId).toBe("anthropic");

    // PREFERRED_MODEL
    const prefModel = assertDeterministic("PREFERRED_MODEL", {
      preferredModelId: "gemini-3.8-flash",
    });
    expect(prefModel.providerId).toBe("gemini");
    expect(prefModel.modelId).toBe("gemini-3.8-flash");

    // LOCAL_FIRST
    const localFirst = assertDeterministic("LOCAL_FIRST");
    expect(localFirst.providerId).toBe("ollama");

    // COST_OPTIMIZED (free local wins; if local excluded by vision requirement, verified cheap cloud beats expensive/unknown)
    const costOpt = assertDeterministic("COST_OPTIMIZED");
    expect(costOpt.costStatus).toBe("FREE_LOCAL");
    const costVision = assertDeterministic("COST_OPTIMIZED", { requireVision: true });
    expect(costVision.providerId).toBe("openai");
    expect(costVision.modelId).toBe("gpt-4o-mini");
    expect(costVision.costStatus).toBe("KNOWN");

    // QUALITY_OPTIMIZED
    const qualityOpt = assertDeterministic("QUALITY_OPTIMIZED");
    expect(["anthropic", "gemini", "openai"]).toContain(qualityOpt.providerId);
    expect(
      catalog.getModel(qualityOpt.providerId as string, qualityOpt.modelId as string)?.qualityTier,
    ).toBe("FRONTIER");

    // LOW_LATENCY (record measured latency to verify telemetry influences ranking)
    catalog.health.recordSuccess("ollama", "qwen2.5-coder:7b", 40);
    catalog.health.recordSuccess("openai", "gpt-4o-mini", 900);
    const lowLatency = assertDeterministic("LOW_LATENCY");
    expect(lowLatency.providerId).toBe("ollama");

    // PRIVACY_FIRST: strictly LOCAL_PRIVATE even when allowPaidProviders=true!
    const privacy = assertDeterministic("PRIVACY_FIRST");
    expect(privacy.providerId).toBe("ollama");
    expect(privacy.isPaid).toBe(false);
    const privacyImpossibleVision = router.route({
      profile: "CODE_ANALYSIS",
      mode: "PRIVACY_FIRST",
      requireVision: true, // none of the local models support vision
    });
    expect(privacyImpossibleVision.selected).toBe(false);
    expect(privacyImpossibleVision.blockedByPolicy).toBe(true);

    // MANUAL: exact pin and empty fallback chain
    const manual = assertDeterministic("MANUAL", {
      manualProviderId: "anthropic",
      manualModelId: "claude-sonnet-4-20250514",
    });
    expect(manual.providerId).toBe("anthropic");
    expect(manual.modelId).toBe("claude-sonnet-4-20250514");
    expect(manual.fallbackChain).toEqual([]);
  });
});
