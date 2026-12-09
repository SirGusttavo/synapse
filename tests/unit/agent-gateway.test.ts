import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentProviderError, ExecutionError } from "../../src/kernel/errors.js";
import { AgentGateway } from "../../src/modules/agent-gateway/gateway.js";
import {
  type GeminiInteractionsClient,
  GeminiProvider,
} from "../../src/modules/agent-gateway/providers/gemini.provider.js";
import { ToolSchemaConverter } from "../../src/modules/agent-gateway/schema-converter.js";
import { NodeProcessRunner } from "../../src/modules/execution-engine/process-runner.js";
import { createFileTools, FileManager } from "../../src/modules/file-manager/index.js";
import { createGitTools, GitManager } from "../../src/modules/git-manager/index.js";
import {
  createShellExecTool,
  PowerShellAdapter,
  ShellManager,
} from "../../src/modules/shell-manager/index.js";

describe("ToolSchemaConverter — JSON Schema conversion & collision detection", () => {
  it("converts all 21 SYNAPSE tools in input mode without forcing .default() fields as required or emitting unsupported keywords", () => {
    const runner = new NodeProcessRunner();
    const shellMgr = new ShellManager({
      processRunner: runner,
      defaultAdapter: new PowerShellAdapter({ processRunner: runner }),
    });
    const fileMgr = new FileManager({ workspaceDir: process.cwd() });
    const gitMgr = new GitManager({ processRunner: runner, workspaceDir: process.cwd() });

    const allTools = [
      createShellExecTool(shellMgr),
      ...createFileTools(fileMgr),
      ...createGitTools(gitMgr),
    ];

    const converter = new ToolSchemaConverter(allTools);
    const decls = converter.getDeclarations();

    expect(decls).toHaveLength(21);
    expect(converter.resolveApiFunctionName("file.read")).toBe("file__read");
    expect(converter.resolveInternalToolName("file__read")).toBe("file.read");

    const fileListDecl = decls.find((d) => d.name === "file__list");
    expect(fileListDecl?.parameters.required).toBeUndefined();

    const fileReadDecl = decls.find((d) => d.name === "file__read");
    expect(fileReadDecl?.parameters.required).toEqual(["path"]);

    for (const decl of decls) {
      const serialized = JSON.stringify(decl.parameters);
      expect(serialized).not.toContain('"$schema"');
      expect(serialized).not.toContain('"additionalProperties"');
      expect(serialized).not.toContain('"default"');
      expect(serialized).not.toContain('"minLength"');
      expect(serialized).not.toContain('"maxLength"');
      expect(serialized).not.toContain(String(Number.MAX_SAFE_INTEGER));
    }
  });

  it("throws ExecutionError when two internal tools collide on the same API function name", () => {
    const schema = z.object({ a: z.string() });
    const dummyExecute = async () => ({
      status: "completed" as const,
      exitCode: 0,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 1,
    });

    expect(
      () =>
        new ToolSchemaConverter([
          {
            name: "file.read",
            description: "first",
            category: "file",
            defaultPermission: "AUTO",
            inputSchema: schema,
            execute: dummyExecute,
          },
          {
            name: "file__read",
            description: "colliding second",
            category: "file",
            defaultPermission: "AUTO",
            inputSchema: schema,
            execute: dummyExecute,
          },
        ]),
    ).toThrow(ExecutionError);
  });
});

describe("GeminiProvider — Interactions API stateless contract & malformed response defense", () => {
  it("sends store: false with SDK retries disabled and preserves thought signatures and multiple function calls verbatim", async () => {
    const capturedCalls: Record<string, unknown>[] = [];
    const capturedOptions: Array<Record<string, unknown> | undefined> = [];
    const opaqueSignature = "sig_Bearer_1234567890_sk-ant-1234567890abcdef==";

    const mockClient: GeminiInteractionsClient = {
      async create(params, options) {
        capturedCalls.push(params);
        capturedOptions.push(options as Record<string, unknown> | undefined);
        return {
          id: "inter-123",
          status: "requires_action",
          steps: [
            {
              type: "thought",
              signature: opaqueSignature,
              summary: [{ type: "text", text: "Internal reasoning" }],
            },
            {
              type: "function_call",
              id: "call-1",
              name: "file__list",
              arguments: { path: "." },
            },
            {
              type: "function_call",
              id: "call-2",
              name: "git__status",
              arguments: {},
            },
          ],
          usage: {
            total_input_tokens: 120,
            total_output_tokens: 45,
            total_thought_tokens: 35,
            total_tokens: 200,
          },
        };
      },
    };

    const provider = new GeminiProvider({ client: mockClient });
    expect(provider.isConfigured()).toBe(true);
    expect(provider.metadata.id).toBe("gemini");
    expect(provider.metadata.locality).toBe("cloud");
    expect(provider.metadata.costClass).toBe("medium");
    expect(provider.metadata.capabilities.supportsToolCalling).toBe(true);
    expect(provider.metadata.capabilities.supportsReasoningState).toBe(true);
    expect(provider.metadata.capabilities.maxContextTokens).toBeNull();

    const response = await provider.generateInteraction({
      model: "gemini-3.8-flash",
      systemInstruction: "You are SYNAPSE",
      steps: [
        {
          type: "user_input",
          content: [{ type: "text", text: "Check files and git status" }],
        },
      ],
      tools: [],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.model).toBe("gemini-3.8-flash");
    expect(capturedCalls[0]?.store).toBe(false);
    expect(capturedCalls[0]).not.toHaveProperty("previous_interaction_id");
    expect(capturedOptions[0]?.retries).toEqual({ strategy: "none" });

    expect(response.status).toBe("requires_action");
    expect(response.toolCalls).toEqual([
      { callId: "call-1", apiFunctionName: "file__list", rawArguments: { path: "." } },
      { callId: "call-2", apiFunctionName: "git__status", rawArguments: {} },
    ]);

    // Opaque cryptographic signature inside Gemini thought step is encapsulated as provider_state byte-for-byte
    expect(response.outputSteps[0]).toEqual({
      type: "provider_state",
      provider: "gemini",
      stateType: "thought",
      payload: {
        signature: opaqueSignature,
        summary: [{ type: "text", text: "Internal reasoning" }],
      },
    });

    expect(response.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      thoughtTokens: 35,
      totalTokens: 200,
    });
  });

  it("rejects incomplete, cancelled, budget_exceeded, empty and malformed function_call responses", async () => {
    const baseReq = {
      model: "gemini-3.8-flash",
      systemInstruction: "sys",
      steps: [],
      tools: [],
    };

    // 1. status = incomplete
    const incompleteProvider = new GeminiProvider({
      client: {
        async create() {
          return { id: "i-1", status: "incomplete", output_text: "partial" };
        },
      },
    });
    await expect(incompleteProvider.generateInteraction(baseReq)).rejects.toThrow(
      /did not complete normally \(status=incomplete\)/,
    );

    // 2. status = requires_action without any function_call steps
    const emptyActionProvider = new GeminiProvider({
      client: {
        async create() {
          return { id: "i-2", status: "requires_action", steps: [] };
        },
      },
    });
    await expect(emptyActionProvider.generateInteraction(baseReq)).rejects.toThrow(
      /status=requires_action without any function_call steps/,
    );

    // 3. Duplicate call_id in the same turn
    const dupCallIdProvider = new GeminiProvider({
      client: {
        async create() {
          return {
            id: "i-3",
            status: "requires_action",
            steps: [
              { type: "function_call", id: "dup-1", name: "file__list", arguments: {} },
              { type: "function_call", id: "dup-1", name: "git__status", arguments: {} },
            ],
          };
        },
      },
    });
    await expect(dupCallIdProvider.generateInteraction(baseReq)).rejects.toThrow(
      /duplicate function_call id 'dup-1'/,
    );

    // 4. Non-object arguments in function_call (e.g. array or null)
    const badArgsProvider = new GeminiProvider({
      client: {
        async create() {
          return {
            id: "i-4",
            status: "requires_action",
            steps: [
              {
                type: "function_call",
                id: "call-arr",
                name: "file__list",
                arguments: ["not-an-object"] as unknown as Record<string, unknown>,
              },
            ],
          };
        },
      },
    });
    await expect(badArgsProvider.generateInteraction(baseReq)).rejects.toThrow(
      /non-object arguments/,
    );

    // 5. model_output step with embedded error status
    const stepErrProvider = new GeminiProvider({
      client: {
        async create() {
          return {
            id: "i-5",
            status: "completed",
            steps: [
              {
                type: "model_output",
                error: { code: 400, message: "Blocked by safety filter" },
              },
            ],
          };
        },
      },
    });
    await expect(stepErrProvider.generateInteraction(baseReq)).rejects.toThrow(
      /model_output step reported error: Blocked by safety filter/,
    );

    // 6. Completely empty response
    const emptyProvider = new GeminiProvider({
      client: {
        async create() {
          return { id: "i-6", status: "completed", steps: [] };
        },
      },
    });
    await expect(emptyProvider.generateInteraction(baseReq)).rejects.toThrow(
      /empty interaction response/,
    );
  });

  it("redacts secrets from SDK exception messages before throwing AgentProviderError", async () => {
    const failingClient: GeminiInteractionsClient = {
      async create() {
        throw new Error("HTTP 401 Unauthorized for key AIzaSySecretKeyValue123456789012345");
      },
    };

    const provider = new GeminiProvider({ client: failingClient });

    try {
      await provider.generateInteraction({
        model: "gemini-3.8-flash",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      });
      throw new Error("Expected generateInteraction to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AgentProviderError);
      expect((error as Error).message).not.toContain("AIzaSySecretKeyValue123456789012345");
      expect((error as Error).message).toContain("[REDACTED]");
    }
  });
});

describe("AgentGateway — Retries, Timeouts, Cost Protection and Provider Agnosticism", () => {
  it("retries transient 429 rate-limit failures and succeeds on retry", async () => {
    let attempts = 0;
    const client: GeminiInteractionsClient = {
      async create() {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("HTTP 429 Too Many Requests: rate limit exceeded");
        }
        return {
          id: "inter-retry-ok",
          status: "completed",
          output_text: "Success after retry",
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: "Success after retry" }],
            },
          ],
          usage: { total_input_tokens: 10, total_output_tokens: 5, total_tokens: 15 },
        };
      },
    };

    const gateway = new AgentGateway({
      defaultProvider: new GeminiProvider({ client }),
      requestTimeoutMs: 5_000,
      maxRetries: 2,
      retryBaseDelayMs: 10,
      isPaidAllowed: () => true,
    });

    const res = await gateway.generateInteraction({
      model: "gemini-3.8-flash",
      systemInstruction: "sys",
      steps: [],
      tools: [],
    });

    expect(attempts).toBe(2);
    expect(res.outputText).toBe("Success after retry");
  });

  it("does NOT automatically retry on local requestTimeoutMs by default to prevent duplicate token charges", async () => {
    let attempts = 0;
    const slowClient: GeminiInteractionsClient = {
      async create(_params, options) {
        attempts += 1;
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(new Error("Request aborted by timeout")),
            { once: true },
          );
        });
        return { id: "never", status: "completed", output_text: "never" };
      },
    };

    const gateway = new AgentGateway({
      defaultProvider: new GeminiProvider({ client: slowClient }),
      requestTimeoutMs: 40,
      maxRetries: 3,
      retryBaseDelayMs: 10,
      isPaidAllowed: () => true,
    });

    await expect(
      gateway.generateInteraction({
        model: "gemini-3.8-flash",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toThrow(/exceeded timeout of 40ms/);

    // Must only attempt ONCE (no automatic retry on client timeout)
    expect(attempts).toBe(1);
  });

  it("supports non-Gemini providers via provider-agnostic IAgentProvider and isolates foreign provider_state steps", async () => {
    const sentToGemini: Array<Record<string, unknown>> = [];
    const geminiProvider = new GeminiProvider({
      client: {
        async create(params) {
          sentToGemini.push(params);
          return {
            id: "gem-1",
            status: "completed",
            output_text: "Gemini handled native state and ignored foreign state",
            steps: [
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: "Gemini handled native state and ignored foreign state",
                  },
                ],
              },
            ],
            usage: { total_input_tokens: 15, total_output_tokens: 10, total_tokens: 25 },
          };
        },
      },
    });

    const mockLocalProvider = {
      id: "mock-local",
      displayName: "Mock Local LLM",
      metadata: {
        id: "mock-local",
        displayName: "Mock Local LLM",
        locality: "local" as const,
        costClass: "free" as const,
        capabilities: {
          supportsToolCalling: true,
          supportsStreaming: false,
          supportsReasoningState: false,
          maxContextTokens: 32_768,
        },
      },
      isConfigured: () => true,
      async generateInteraction() {
        return {
          interactionId: "local-1",
          status: "completed" as const,
          outputText: "Handled locally without Gemini-specific fields",
          toolCalls: [],
          outputSteps: [
            {
              type: "model_output" as const,
              content: [
                {
                  type: "text" as const,
                  text: "Handled locally without Gemini-specific fields",
                },
              ],
            },
          ],
          usage: { inputTokens: 8, outputTokens: 6, thoughtTokens: 0, totalTokens: 14 },
        };
      },
    };

    const gateway = new AgentGateway({
      defaultProvider: geminiProvider,
      requestTimeoutMs: 5_000,
      maxRetries: 0,
      isPaidAllowed: () => true,
    });
    gateway.registerProvider(mockLocalProvider);

    expect(gateway.listProviders().map((p) => p.id)).toEqual(["gemini", "mock-local"]);
    expect(gateway.getProviderMetadata("mock-local").locality).toBe("local");
    expect(gateway.getProviderMetadata("mock-local").costClass).toBe("free");
    expect(gateway.getProviderMetadata("mock-local").capabilities.maxContextTokens).toBe(32_768);

    const localRes = await gateway.generateInteraction(
      {
        model: "local-coder-7b",
        systemInstruction: "sys",
        steps: [{ type: "user_input", content: [{ type: "text", text: "Hello local" }] }],
        tools: [],
      },
      "mock-local",
    );
    expect(localRes.outputText).toBe("Handled locally without Gemini-specific fields");

    // Gemini must unwrap its own provider_state back to thought, and skip foreign provider_state
    await gateway.generateInteraction(
      {
        model: "gemini-3.8-flash",
        systemInstruction: "sys",
        steps: [
          { type: "user_input", content: [{ type: "text", text: "Continue" }] },
          {
            type: "provider_state",
            provider: "gemini",
            stateType: "thought",
            payload: { signature: "opaque_gem_sig_123==" },
          },
          {
            type: "provider_state",
            provider: "mock-local",
            stateType: "kv_cache_hint",
            payload: { slot: 7 },
          },
        ],
        tools: [],
      },
      "gemini",
    );

    const wireSteps = sentToGemini[0]?.input as Array<Record<string, unknown>>;
    expect(wireSteps).toEqual([
      { type: "user_input", content: [{ type: "text", text: "Continue" }] },
      { type: "thought", signature: "opaque_gem_sig_123==" },
    ]);
  });
});
