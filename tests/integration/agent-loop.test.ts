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

  // Live Gemini API test: strictly opt-in via SYNAPSE_LIVE_GEMINI_TESTS=1
  const runLiveGemini =
    process.env.SYNAPSE_LIVE_GEMINI_TESTS === "1" &&
    Boolean(resolveGeminiApiKey(process.cwd(), process.env));

  it.skipIf(!runLiveGemini)(
    "executes a live opt-in conversation with Google Gemini Interactions API",
    async () => {
      const ws = createTempDir("synapse-live-gemini-");
      fs.writeFileSync(path.join(ws, "info.txt"), "SYNAPSE_LIVE_VERIFICATION_42\n", "utf8");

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
          prompt: "Read the file info.txt using file__read and tell me its exact content.",
        });

        expect(res.session.status).toBe("COMPLETED");
        expect(res.toolCallsExecuted).toBeGreaterThanOrEqual(1);
        expect(res.outputText).toContain("SYNAPSE_LIVE_VERIFICATION_42");
      } finally {
        db.close();
      }
    },
  );
});
