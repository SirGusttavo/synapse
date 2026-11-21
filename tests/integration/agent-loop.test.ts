import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentConfigSchema,
  resolveGeminiApiKey,
  SecurityConfigSchema,
} from "../../src/config/index.js";
import {
  AgentGateway,
  AgentLoop,
  ContextManager,
  type GeminiInteractionsClient,
  GeminiProvider,
  ToolCallDispatcher,
  ToolSchemaConverter,
} from "../../src/modules/agent-gateway/index.js";
import { AuditService, createSynapseLogger } from "../../src/modules/audit/index.js";
import {
  ExecutionEngine,
  NodeProcessRunner,
  ToolRegistry,
} from "../../src/modules/execution-engine/index.js";
import { createFileTools, FileManager } from "../../src/modules/file-manager/index.js";
import { createGitTools, GitManager } from "../../src/modules/git-manager/index.js";
import { type IApprovalHandler, PolicyEngine } from "../../src/modules/security/index.js";
import {
  createShellExecTool,
  PowerShellAdapter,
  ShellManager,
} from "../../src/modules/shell-manager/index.js";
import { TaskManager } from "../../src/modules/task-manager/index.js";
import {
  SqliteAuditRepository,
  SqliteSessionRepository,
  SqliteTaskRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-agent-loop-"): string {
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

function createAgentTestHarness(
  workspaceDir: string,
  client: GeminiInteractionsClient,
  options?: {
    approvalHandler?: IApprovalHandler;
    agentConfigOverrides?: Partial<ReturnType<typeof AgentConfigSchema.parse>>;
  },
) {
  const db = new SynapseDatabase(":memory:");
  const sessionRepository = new SqliteSessionRepository(db.db);
  const taskRepository = new SqliteTaskRepository(db.db);
  const auditRepository = new SqliteAuditRepository(db.db);

  const logger = createSynapseLogger({ level: "silent" });
  const auditService = new AuditService({ repository: auditRepository, logger });

  const securityConfig = SecurityConfigSchema.parse({});
  const policyEngine = new PolicyEngine({
    workspaceDir,
    securityConfig,
    approvalHandler: options?.approvalHandler,
  });

  const processRunner = new NodeProcessRunner();
  const shellManager = new ShellManager({
    processRunner,
    defaultAdapter: new PowerShellAdapter({ processRunner }),
  });
  const fileManager = new FileManager({ workspaceDir });
  const gitManager = new GitManager({ processRunner, workspaceDir });

  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createShellExecTool(shellManager));
  for (const t of createFileTools(fileManager)) {
    toolRegistry.register(t);
  }
  for (const t of createGitTools(gitManager)) {
    toolRegistry.register(t);
  }

  const executionEngine = new ExecutionEngine({
    registry: toolRegistry,
    defaultTimeoutMs: 10_000,
    defaultMaxOutputBytes: 262_144,
  });

  const taskManager = new TaskManager({
    taskRepository,
    policyEngine,
    executionEngine,
    auditLogger: auditService,
  });

  const agentConfig = {
    ...AgentConfigSchema.parse({}),
    ...options?.agentConfigOverrides,
  };

  const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
  const contextManager = new ContextManager(sessionRepository);
  const dispatcher = new ToolCallDispatcher({
    sessionRepository,
    toolRegistry,
    schemaConverter,
    taskManager,
    maxToolResultChars: agentConfig.maxToolResultChars,
  });

  const provider = new GeminiProvider({ client });
  const gateway = new AgentGateway({
    defaultProvider: provider,
    requestTimeoutMs: agentConfig.requestTimeoutMs,
    maxRetries: agentConfig.maxRetries,
  });

  const agentLoop = new AgentLoop({
    sessionRepository,
    contextManager,
    gateway,
    schemaConverter,
    dispatcher,
    workspaceDir,
    agentConfig,
  });

  return { db, sessionRepository, auditService, contextManager, agentLoop };
}

describe("Integration — AgentLoop multi-turn stateless function calling", () => {
  it("executes multiple function calls sequentially, preserves thought signatures and completes reasoning", async () => {
    const ws = createTempDir();
    const sentInputs: unknown[][] = [];
    const thoughtSig = "sig_opaque_crypto_token_Bearer_xyz987==";

    let turn = 0;
    const mockClient: GeminiInteractionsClient = {
      async create(params) {
        turn += 1;
        expect(params.store).toBe(false);
        expect(params.model).toBe("gemini-3.8-flash");
        const inputSteps = Array.isArray(params.input) ? params.input : [];
        sentInputs.push(inputSteps);

        if (turn === 1) {
          return {
            id: "inter-turn-1",
            status: "requires_action",
            steps: [
              {
                type: "thought",
                signature: thoughtSig,
                summary: [{ type: "text", text: "Creating and reading welcome.txt" }],
              },
              {
                type: "function_call",
                id: "call-create-1",
                name: "file__create",
                arguments: {
                  path: "welcome.txt",
                  content: "SYNAPSE Agent Gateway Phase 3\n",
                  overwrite: true,
                },
              },
              {
                type: "function_call",
                id: "call-read-2",
                name: "file__read",
                arguments: {
                  path: "welcome.txt",
                },
              },
            ],
            usage: {
              total_input_tokens: 150,
              total_output_tokens: 40,
              total_thought_tokens: 20,
              total_tokens: 210,
            },
          };
        }

        return {
          id: "inter-turn-2",
          status: "completed",
          output_text: "File welcome.txt was created and verified.",
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: "File welcome.txt was created and verified." }],
            },
          ],
          usage: {
            total_input_tokens: 260,
            total_output_tokens: 25,
            total_thought_tokens: 10,
            total_tokens: 295,
          },
        };
      },
    };

    const { db, auditService, agentLoop } = createAgentTestHarness(ws, mockClient);

    try {
      const result = await agentLoop.run({
        prompt: "Create welcome.txt and read it back.",
      });

      expect(result.session.status).toBe("COMPLETED");
      expect(result.session.model).toBe("gemini-3.8-flash");
      expect(result.iterationsUsed).toBe(2);
      expect(result.toolCallsExecuted).toBe(2);
      expect(result.outputText).toBe("File welcome.txt was created and verified.");
      expect(result.usage.totalTokens).toBe(505);

      // Verify Turn 2 stateless input contained user_input, thought (with intact signature),
      // both function_calls and both matching function_results!
      const secondTurnSteps = sentInputs[1] as Array<Record<string, unknown>>;
      expect(secondTurnSteps.map((s) => s.type)).toEqual([
        "user_input",
        "thought",
        "function_call",
        "function_call",
        "function_result",
        "function_result",
      ]);
      expect(secondTurnSteps[1]?.signature).toBe(thoughtSig);
      expect(secondTurnSteps[4]?.call_id).toBe("call-create-1");
      expect(secondTurnSteps[5]?.call_id).toBe("call-read-2");
      const readResult = (secondTurnSteps[5]?.result ?? {}) as Record<string, unknown>;
      expect(JSON.stringify(readResult.stdout)).toContain("SYNAPSE Agent Gateway Phase 3");

      // Both tool executions were audited through TaskManager
      const audits = auditService.query({ limit: 10 });
      expect(audits).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("truncates older cycles in ContextManager without splitting thought/function_call/function_result cycles", () => {
    const ws = createTempDir();
    const dummyClient: GeminiInteractionsClient = {
      async create() {
        return { id: "x", status: "completed", output_text: "ok" };
      },
    };
    const { db, sessionRepository, contextManager } = createAgentTestHarness(ws, dummyClient);

    try {
      const now = new Date().toISOString();
      sessionRepository.createSession({
        id: "s-trunc",
        provider: "gemini",
        model: "gemini-3.8-flash",
        workspaceDir: ws,
        status: "ACTIVE",
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalThoughtTokens: 0,
        totalTokens: 0,
        iterationCount: 0,
        toolCallCount: 0,
        createdAt: now,
        updatedAt: now,
      });

      // Cycle 1 (old completed cycle, ~400 chars)
      const c1 = contextManager.startNewCycleWithUserInput("s-trunc", "A".repeat(200));
      contextManager.appendProtocolSteps("s-trunc", c1, [
        { type: "model_output", content: [{ type: "text", text: "B".repeat(200) }] },
      ]);

      // Cycle 2 (active cycle with thought + function_call + function_result)
      const c2 = contextManager.startNewCycleWithUserInput("s-trunc", "Run status");
      contextManager.appendProtocolSteps("s-trunc", c2, [
        { type: "thought", signature: "sig-c2" },
        { type: "function_call", id: "call-c2", name: "git__status", arguments: {} },
      ]);
      contextManager.appendFunctionResults("s-trunc", c2, [
        { type: "function_result", call_id: "call-c2", name: "git__status", result: { ok: true } },
      ]);

      // Set budget small enough that only Cycle 2 fits
      const window = contextManager.buildContextWindow("s-trunc", 350);
      expect(window.totalCycles).toBe(2);
      expect(window.includedCycles).toBe(1);
      expect(window.truncatedCycles).toBe(1);
      expect(window.steps.map((s) => s.type)).toEqual([
        "user_input",
        "thought",
        "function_call",
        "function_result",
      ]);
    } finally {
      db.close();
    }
  });

  it("preserves custom model/provider on session resumption and reconciles interrupted function_call cycles automatically", async () => {
    const ws = createTempDir();
    const sentModels: string[] = [];
    const sentInputs: unknown[] = [];

    const mockClient: GeminiInteractionsClient = {
      async create(params) {
        sentModels.push(String(params.model));
        sentInputs.push(params.input);
        return {
          id: `res-${sentModels.length}`,
          status: "completed",
          output_text: `Turn ${sentModels.length} complete`,
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: `Turn ${sentModels.length} complete` }],
            },
          ],
          usage: {
            total_input_tokens: 40,
            total_output_tokens: 15,
            total_thought_tokens: 5,
            total_tokens: 60,
          },
        };
      },
    };

    const { db, sessionRepository, contextManager, agentLoop } = createAgentTestHarness(
      ws,
      mockClient,
    );

    try {
      // 1. First run creates session with explicit non-default model "gemini-3.8-pro"
      const firstRun = await agentLoop.run({
        prompt: "Start session with pro model",
        model: "gemini-3.8-pro",
      });
      expect(firstRun.session.model).toBe("gemini-3.8-pro");
      expect(firstRun.session.provider).toBe("gemini");

      // 2. Simulate an interrupted cycle (Cycle 2) where 2 function_call steps were persisted,
      //    call-ok completed in agent_tool_calls, call-hung remained IN_PROGRESS, and process crashed before function_result steps were appended!
      const c2 = contextManager.startNewCycleWithUserInput(
        firstRun.session.id,
        "Run two tools and crash",
      );
      contextManager.appendProtocolSteps(firstRun.session.id, c2, [
        { type: "thought", signature: "sig-interrupted-c2==" },
        { type: "function_call", id: "call-ok", name: "file__list", arguments: { path: "." } },
        {
          type: "function_call",
          id: "call-hung",
          name: "file__create",
          arguments: { path: "x.txt", content: "y" },
        },
      ]);
      const now = new Date().toISOString();
      sessionRepository.createToolCall({
        sessionId: firstRun.session.id,
        callId: "call-ok",
        taskId: "t-ok",
        toolName: "file.list",
        apiFunctionName: "file__list",
        sanitizedArgsJson: '{"path":"."}',
        status: "COMPLETED",
        isError: false,
        sanitizedResultJson: JSON.stringify({ status: "completed", stdout: "file1.txt" }),
        createdAt: now,
        updatedAt: now,
      });
      sessionRepository.createToolCall({
        sessionId: firstRun.session.id,
        callId: "call-hung",
        taskId: null,
        toolName: "file.create",
        apiFunctionName: "file__create",
        sanitizedArgsJson: '{"content":"y","path":"x.txt"}',
        status: "IN_PROGRESS",
        isError: false,
        sanitizedResultJson: null,
        createdAt: now,
        updatedAt: now,
      });

      // 3. Resume session WITHOUT passing model or providerId -> must preserve "gemini-3.8-pro" and reconcile Cycle 2!
      const secondRun = await agentLoop.run({
        sessionId: firstRun.session.id,
        prompt: "Resume after crash",
      });

      expect(secondRun.session.model).toBe("gemini-3.8-pro");
      expect(secondRun.session.provider).toBe("gemini");
      expect(sentModels).toEqual(["gemini-3.8-pro", "gemini-3.8-pro"]);
      expect(secondRun.session.totalTokens).toBe(120);

      // Verify Cycle 2 was repaired with both function_result steps before Cycle 3's user_input
      const secondTurnSteps = sentInputs[1] as Array<Record<string, unknown>>;
      expect(secondTurnSteps.map((s) => s.type)).toEqual([
        "user_input",
        "model_output",
        "user_input",
        "thought",
        "function_call",
        "function_call",
        "function_result",
        "function_result",
        "user_input",
      ]);
      expect(secondTurnSteps[6]?.call_id).toBe("call-ok");
      expect(secondTurnSteps[6]?.is_error).toBe(false);
      expect(secondTurnSteps[7]?.call_id).toBe("call-hung");
      expect(secondTurnSteps[7]?.is_error).toBe(true);
      expect(JSON.stringify(secondTurnSteps[7]?.result)).toContain("indeterminate");

      // And call-hung in agent_tool_calls is now locked as INDETERMINATE
      expect(sessionRepository.findToolCall(firstRun.session.id, "call-hung")?.status).toBe(
        "INDETERMINATE",
      );
    } finally {
      db.close();
    }
  });

  it("transitions session to ABORTED when cancelled during API request or during human approval without executing subsequent tools", async () => {
    const ws = createTempDir();
    fs.writeFileSync(path.join(ws, "keep.txt"), "do not delete\n", "utf8");

    // Part A: Cancel during API request
    const apiAbortController = new AbortController();
    const slowApiClient: GeminiInteractionsClient = {
      async create(_params, options) {
        apiAbortController.abort();
        if (options?.signal?.aborted) {
          throw new Error("API request aborted");
        }
        return { id: "x", status: "completed", output_text: "never" };
      },
    };

    const harnessA = createAgentTestHarness(ws, slowApiClient);
    try {
      await expect(
        harnessA.agentLoop.run({
          prompt: "Cancel during API",
          signal: apiAbortController.signal,
        }),
      ).rejects.toThrow();

      const sessionA = harnessA.sessionRepository.listRecentSessions(1)[0];
      expect(sessionA?.status).toBe("ABORTED");
    } finally {
      harnessA.db.close();
    }

    // Part B: Cancel during Human Approval (first tool is file__delete requiring approval, second tool is file__create)
    const approvalAbortController = new AbortController();
    const abortingApprovalHandler: IApprovalHandler = {
      async requestApproval(_req, _signal) {
        approvalAbortController.abort();
        return { approved: false, approvedBy: null, reason: "Operator cancelled" };
      },
    };

    const twoToolsClient: GeminiInteractionsClient = {
      async create() {
        return {
          id: "int-appr",
          status: "requires_action",
          steps: [
            {
              type: "function_call",
              id: "call-del-abort",
              name: "file__delete",
              arguments: { path: "keep.txt" },
            },
            {
              type: "function_call",
              id: "call-never-run",
              name: "file__create",
              arguments: { path: "should-not-exist.txt", content: "nope" },
            },
          ],
          usage: { total_input_tokens: 20, total_output_tokens: 10, total_tokens: 30 },
        };
      },
    };

    const harnessB = createAgentTestHarness(ws, twoToolsClient, {
      approvalHandler: abortingApprovalHandler,
    });
    try {
      await expect(
        harnessB.agentLoop.run({
          prompt: "Delete file and create another",
          signal: approvalAbortController.signal,
        }),
      ).rejects.toThrow(/aborted by signal/);

      const sessionB = harnessB.sessionRepository.listRecentSessions(1)[0];
      expect(sessionB?.status).toBe("ABORTED");
      expect(fs.existsSync(path.join(ws, "keep.txt"))).toBe(true);
      expect(fs.existsSync(path.join(ws, "should-not-exist.txt"))).toBe(false);

      // Verify both function_call steps in the aborted cycle were reconciled with function_result steps
      const steps = harnessB.sessionRepository.listSessionSteps(sessionB?.id ?? "");
      expect(steps.filter((s) => s.stepType === "function_result")).toHaveLength(2);
    } finally {
      harnessB.db.close();
    }
  });

  // Live Gemini API smoke test: strictly opt-in via SYNAPSE_LIVE_GEMINI_TESTS=1
  const runLiveGemini =
    process.env.SYNAPSE_LIVE_GEMINI_TESTS === "1" &&
    Boolean(resolveGeminiApiKey(process.cwd(), process.env));

  it.skipIf(!runLiveGemini)(
    "executes a live opt-in smoke test with Google Gemini Interactions API using read-only file.list",
    async () => {
      const ws = createTempDir("synapse-live-gemini-");
      fs.writeFileSync(
        path.join(ws, "synapse-smoke-42.txt"),
        "SYNAPSE_LIVE_VERIFICATION_42\n",
        "utf8",
      );

      const apiKey = resolveGeminiApiKey(process.cwd(), process.env);
      const db = new SynapseDatabase(":memory:");
      try {
        const sessionRepository = new SqliteSessionRepository(db.db);
        const taskRepository = new SqliteTaskRepository(db.db);
        const auditRepository = new SqliteAuditRepository(db.db);
        const logger = createSynapseLogger({ level: "silent" });
        const auditService = new AuditService({ repository: auditRepository, logger });
        const policyEngine = new PolicyEngine({
          workspaceDir: ws,
          securityConfig: SecurityConfigSchema.parse({}),
        });
        const fileManager = new FileManager({ workspaceDir: ws });
        const toolRegistry = new ToolRegistry();
        for (const t of createFileTools(fileManager)) {
          toolRegistry.register(t);
        }
        const executionEngine = new ExecutionEngine({
          registry: toolRegistry,
          defaultTimeoutMs: 10_000,
          defaultMaxOutputBytes: 262_144,
        });
        const taskManager = new TaskManager({
          taskRepository,
          policyEngine,
          executionEngine,
          auditLogger: auditService,
        });
        const agentConfig = AgentConfigSchema.parse({});
        const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
        const contextManager = new ContextManager(sessionRepository);
        const dispatcher = new ToolCallDispatcher({
          sessionRepository,
          toolRegistry,
          schemaConverter,
          taskManager,
          maxToolResultChars: agentConfig.maxToolResultChars,
        });
        const provider = new GeminiProvider({ apiKey });
        const gateway = new AgentGateway({
          defaultProvider: provider,
          requestTimeoutMs: agentConfig.requestTimeoutMs,
          maxRetries: agentConfig.maxRetries,
        });
        const loop = new AgentLoop({
          sessionRepository,
          contextManager,
          gateway,
          schemaConverter,
          dispatcher,
          workspaceDir: ws,
          agentConfig,
        });

        const res = await loop.run({
          prompt:
            "List the files in the root workspace directory using file__list and tell me the exact filename you found.",
        });

        expect(res.session.status).toBe("COMPLETED");
        expect(res.toolCallsExecuted).toBeGreaterThanOrEqual(1);
        expect(res.outputText).toContain("synapse-smoke-42.txt");
      } finally {
        db.close();
      }
    },
  );
});
