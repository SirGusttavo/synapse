import { describe, expect, it } from "vitest";
import {
  AgentProviderError,
  PolicyDeniedError,
  ResourceLimitError,
} from "../../src/kernel/errors.js";
import type { ModelCatalogEntry } from "../../src/kernel/index.js";
import {
  AgentGateway,
  type IAgentProvider,
  ProviderRegistry,
  type ProviderTurnRequest,
  type ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import {
  AiExecutionEngine,
  AiResourceAccountingService,
  ModelCatalog,
  ModelRouter,
} from "../../src/modules/ai-intelligence/index.js";
import { ResourceManager } from "../../src/modules/autonomy/index.js";
import {
  SqliteResourceRepository,
  SqliteStage7Repository,
  SynapseDatabase,
} from "../../src/storage/index.js";

function createTestStack(opts?: {
  allowPaid?: boolean;
  providers?: IAgentProvider[];
  maxRetries?: number;
  requestTimeoutMs?: number;
}) {
  const db = new SynapseDatabase(":memory:");
  const resourceRepo = new SqliteResourceRepository(db.db);
  const resourceManager = new ResourceManager(resourceRepo);
  if (opts?.allowPaid) {
    resourceManager.updateLimits({ allowPaidProviders: true });
  }
  const stage7Repo = new SqliteStage7Repository(db);

  const providers = opts?.providers ?? [];
  const gateway = new AgentGateway({
    defaultProvider: providers[0] as IAgentProvider,
    requestTimeoutMs: opts?.requestTimeoutMs ?? 2_000,
    maxRetries: opts?.maxRetries ?? 1,
    retryBaseDelayMs: 10,
    isPaidAllowed: () => resourceManager.getLimits().allowPaidProviders,
  });
  for (const p of providers.slice(1)) {
    gateway.registerProvider(p);
  }

  const providerRegistry = new ProviderRegistry({ gateway });
  const catalog = new ModelCatalog({ repository: stage7Repo, seedDefaults: true });
  const router = new ModelRouter({
    catalog,
    providerRegistry,
    isPaidAllowed: () => resourceManager.getLimits().allowPaidProviders,
    allowedProviders: () => resourceManager.getLimits().allowedProviders,
  });
  const accounting = new AiResourceAccountingService({
    resourceManager,
    repository: stage7Repo,
  });
  const engine = new AiExecutionEngine({
    gateway,
    providerRegistry,
    catalog,
    router,
    accounting,
  });

  return {
    db,
    resourceManager,
    stage7Repo,
    gateway,
    providerRegistry,
    catalog,
    router,
    accounting,
    engine,
  };
}

describe("Stage 7 — AI Execution Engine, Fallback, Cancellation & Resource Accounting", () => {
  it("handles rate limits with automatic cross-provider fallback and records honest UNKNOWN vs FREE_LOCAL cost", async () => {
    let primaryCalls = 0;
    const rateLimitedCloud: IAgentProvider = {
      id: "openai",
      displayName: "Rate-Limited OpenAI",
      metadata: {
        id: "openai",
        displayName: "Rate-Limited OpenAI",
        locality: "cloud",
        costClass: "medium",
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsReasoningState: false,
          maxContextTokens: 128_000,
        },
      },
      isConfigured: () => true,
      async generateInteraction(): Promise<ProviderTurnResponse> {
        primaryCalls += 1;
        throw new AgentProviderError("HTTP 429 rate limit exceeded", {
          details: {
            provider: "openai",
            httpStatus: 429,
            normalizedCode: "RATE_LIMITED",
            retryable: true,
            retryAfterMs: 5,
          },
        });
      },
    };

    const healthyLocal: IAgentProvider = {
      id: "ollama",
      displayName: "Healthy Local Ollama",
      metadata: {
        id: "ollama",
        displayName: "Healthy Local Ollama",
        locality: "local",
        costClass: "free",
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsReasoningState: false,
          maxContextTokens: 32_768,
        },
      },
      isConfigured: () => true,
      async generateInteraction(req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
        return {
          interactionId: "fallback-ok",
          status: "completed",
          outputText: `Recovered on ${req.model}`,
          toolCalls: [],
          outputSteps: [
            {
              type: "model_output",
              content: [{ type: "text", text: `Recovered on ${req.model}` }],
            },
          ],
          usage: { inputTokens: 80, outputTokens: 40, thoughtTokens: 0, totalTokens: 120 },
        };
      },
    };

    const stack = createTestStack({
      allowPaid: true,
      providers: [rateLimitedCloud, healthyLocal],
      maxRetries: 1,
    });

    try {
      const result = await stack.engine.execute({
        projectId: "proj-alpha",
        workOrderId: "wo-1",
        profile: "CODE_ANALYSIS",
        routingMode: "PREFERRED_PROVIDER",
        preferredProviderId: "openai",
        systemInstruction: "Analyze code",
        prompt: "Check architecture",
      });

      expect(primaryCalls).toBe(2); // initial attempt + 1 gateway retry
      expect(result.fallbackUsed).toBe(true);
      expect(result.providerId).toBe("ollama");
      expect(result.accounting.status).toBe("FALLBACK_SUCCEEDED");
      expect(result.accounting.costStatus).toBe("FREE_LOCAL");
      expect(result.accounting.actualCostUsd).toBe(0);

      // Verify both the failed primary attempt and the succeeded fallback are persisted in accounting
      const summary = stack.accounting.summarizeUsage({ projectId: "proj-alpha" });
      expect(summary.totalRequests).toBe(2);
      expect(summary.failedRequests).toBe(1);
      expect(summary.completedRequests).toBe(1);
      expect(summary.unknownCostRequests).toBe(1); // unpriced failed cloud call classified UNKNOWN
      expect(summary.totalTokens).toBe(120);
    } finally {
      stack.db.close();
    }
  });

  it("enforces timeout, cancellation propagation, and MANUAL no-fallback discipline", async () => {
    const slowProvider: IAgentProvider = {
      id: "ollama",
      displayName: "Slow Local",
      metadata: {
        id: "ollama",
        displayName: "Slow Local",
        locality: "local",
        costClass: "free",
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsReasoningState: false,
          maxContextTokens: 32_768,
        },
      },
      isConfigured: () => true,
      async generateInteraction(req: ProviderTurnRequest): Promise<ProviderTurnResponse> {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("should have aborted")), 10_000);
          req.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    };

    const stack = createTestStack({
      providers: [slowProvider],
      maxRetries: 0,
      requestTimeoutMs: 60,
    });

    try {
      // Timeout
      await expect(
        stack.engine.execute({
          projectId: "proj-timeout",
          profile: "CLASSIFICATION",
          routingMode: "MANUAL",
          manualProviderId: "ollama",
          manualModelId: "qwen2.5-coder:7b",
          systemInstruction: "sys",
          prompt: "slow",
          timeoutMs: 50,
        }),
      ).rejects.toBeInstanceOf(AgentProviderError);

      // Cancellation via AbortController
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 25);
      await expect(
        stack.engine.execute({
          projectId: "proj-cancel",
          profile: "CLASSIFICATION",
          routingMode: "LOCAL_FIRST",
          systemInstruction: "sys",
          prompt: "cancel me",
          timeoutMs: 5_000,
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(AgentProviderError);

      const cancelSummary = stack.accounting.summarizeUsage({ projectId: "proj-cancel" });
      expect(cancelSummary.cancelledRequests).toBe(1);
    } finally {
      stack.db.close();
    }
  });

  it("enforces token budgets, USD cost budgets, RPM quotas, concurrency caps, and paid-provider blocks", async () => {
    const cloudProvider: IAgentProvider = {
      id: "openai",
      displayName: "OpenAI",
      metadata: {
        id: "openai",
        displayName: "OpenAI",
        locality: "cloud",
        costClass: "medium",
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsReasoningState: false,
          maxContextTokens: 128_000,
        },
      },
      isConfigured: () => true,
      async generateInteraction(): Promise<ProviderTurnResponse> {
        await new Promise((r) => setTimeout(r, 40));
        return {
          interactionId: "oai-1",
          status: "completed",
          outputText: "ok",
          toolCalls: [],
          outputSteps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
          usage: { inputTokens: 1_000, outputTokens: 500, thoughtTokens: 0, totalTokens: 1_500 },
        };
      },
    };

    const stack = createTestStack({ allowPaid: false, providers: [cloudProvider], maxRetries: 0 });
    try {
      // Blocked when allowPaidProviders=false
      await expect(
        stack.engine.execute({
          profile: "CODE_ANALYSIS",
          routingMode: "AUTO",
          systemInstruction: "sys",
          prompt: "hello",
        }),
      ).rejects.toBeInstanceOf(PolicyDeniedError);

      // Opt in to paid providers with verified pricing
      stack.resourceManager.updateLimits({ allowPaidProviders: true });
      const verifiedEntry: ModelCatalogEntry = {
        ...(stack.catalog.getModel("openai", "gpt-4.1") as ModelCatalogEntry),
        pricing: {
          currency: "USD",
          inputPerMillionUsd: 2.0,
          outputPerMillionUsd: 8.0,
          source: "verified-test-schedule",
          verifiedAt: "2026-12-10T00:00:00Z",
          verified: true,
        },
        source: "USER_OVERRIDE",
      };
      stack.catalog.registerModel(verifiedEntry);

      // Per-execution token budget exceeded
      await expect(
        stack.engine.execute({
          profile: "CODE_ANALYSIS",
          routingMode: "MANUAL",
          manualProviderId: "openai",
          manualModelId: "gpt-4.1",
          systemInstruction: "sys",
          prompt: "x".repeat(4_000), // ~1,000 tokens + 500 expected output
          budget: { maxTokensPerExecution: 300 },
        }),
      ).rejects.toBeInstanceOf(ResourceLimitError);

      // Successful execution calculates exact KNOWN cost: (1000/1e6)*2 + (500/1e6)*8 = 0.006
      const ok = await stack.engine.execute({
        projectId: "proj-cost",
        profile: "CODE_ANALYSIS",
        routingMode: "MANUAL",
        manualProviderId: "openai",
        manualModelId: "gpt-4.1",
        systemInstruction: "sys",
        prompt: "small",
        budget: { maxProviderRequestsPerMinute: 1 },
      });
      expect(ok.accounting.costStatus).toBe("KNOWN");
      expect(ok.accounting.actualCostUsd).toBeCloseTo(0.006, 6);

      // RPM quota exceeded on second call within same minute
      await expect(
        stack.engine.execute({
          projectId: "proj-cost",
          profile: "CODE_ANALYSIS",
          routingMode: "MANUAL",
          manualProviderId: "openai",
          manualModelId: "gpt-4.1",
          systemInstruction: "sys",
          prompt: "second",
          budget: { maxProviderRequestsPerMinute: 1 },
        }),
      ).rejects.toBeInstanceOf(ResourceLimitError);

      // Concurrency limit enforced
      const release = stack.accounting.acquireExecutionSlot("openai", { maxConcurrentAiCalls: 1 });
      try {
        expect(() =>
          stack.accounting.acquireExecutionSlot("openai", { maxConcurrentAiCalls: 1 }),
        ).toThrow(ResourceLimitError);
      } finally {
        release();
      }
    } finally {
      stack.db.close();
    }
  });
});
