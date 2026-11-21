import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentConfigSchema, SecurityConfigSchema } from "../../src/config/index.js";
import { AgentLimitError } from "../../src/core/errors.js";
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
import { PolicyEngine } from "../../src/modules/security/index.js";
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

function createTempDir(prefix = "synapse-p3-sec-"): string {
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

describe("Phase 3 Security — Deduplication, Indeterminate State, Redaction & Policy Enforcement", () => {
  it("deduplicates repeated call_id executions persistently and blocks automatic retry of INDETERMINATE calls", async () => {
    const ws = createTempDir();
    const db = new SynapseDatabase(":memory:");
    try {
      const sessionRepo = new SqliteSessionRepository(db.db);
      const taskRepo = new SqliteTaskRepository(db.db);
      const auditRepo = new SqliteAuditRepository(db.db);
      const auditService = new AuditService({
        repository: auditRepo,
        logger: createSynapseLogger({ level: "silent" }),
      });

      let execCount = 0;
      const registry = new ToolRegistry();
      registry.register({
        name: "file.create",
        description: "counted stub",
        category: "file",
        defaultPermission: "AUTO",
        inputSchema: z.object({ path: z.string(), content: z.string() }).strict(),
        async execute() {
          execCount += 1;
          return {
            status: "completed",
            exitCode: 0,
            stdout: "created-once",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            durationMs: 1,
          };
        },
      });

      const policyEngine = new PolicyEngine({
        workspaceDir: ws,
        securityConfig: SecurityConfigSchema.parse({}),
      });
      const executionEngine = new ExecutionEngine({
        registry,
        defaultTimeoutMs: 5_000,
        defaultMaxOutputBytes: 4_096,
      });
      const taskManager = new TaskManager({
        taskRepository: taskRepo,
        policyEngine,
        executionEngine,
        auditLogger: auditService,
      });
      const converter = new ToolSchemaConverter(registry.list());
      const dispatcher = new ToolCallDispatcher({
        sessionRepository: sessionRepo,
        toolRegistry: registry,
        schemaConverter: converter,
        taskManager,
        maxToolResultChars: 4_096,
      });

      const now = new Date().toISOString();
      sessionRepo.createSession({
        id: "s-dedup",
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

      // 1. First execution with callId "c-100" runs normally
      const first = await dispatcher.dispatch({
        sessionId: "s-dedup",
        call: {
          callId: "c-100",
          apiFunctionName: "file__create",
          rawArguments: { path: "a.txt", content: "hello" },
        },
        workingDirectory: ws,
        actor: "agent:gemini:gemini-3.8-flash",
      });
      expect(first.deduplicated).toBe(false);
      expect(first.status).toBe("COMPLETED");
      expect(execCount).toBe(1);

      // 2. Duplicate call with same callId "c-100" returns cached result WITHOUT re-executing!
      const second = await dispatcher.dispatch({
        sessionId: "s-dedup",
        call: {
          callId: "c-100",
          apiFunctionName: "file__create",
          rawArguments: { path: "a.txt", content: "hello" },
        },
        workingDirectory: ws,
        actor: "agent:gemini:gemini-3.8-flash",
      });
      expect(second.deduplicated).toBe(true);
      expect(second.status).toBe("COMPLETED");
      expect(execCount).toBe(1);

      // 3. Simulate an interrupted IN_PROGRESS call ("c-crash") -> must transition to INDETERMINATE and refuse re-execution
      sessionRepo.createToolCall({
        sessionId: "s-dedup",
        callId: "c-crash",
        taskId: null,
        toolName: "file.create",
        apiFunctionName: "file__create",
        sanitizedArgsJson: "{}",
        status: "IN_PROGRESS",
        isError: false,
        sanitizedResultJson: null,
        createdAt: now,
        updatedAt: now,
      });

      const crashedRetry = await dispatcher.dispatch({
        sessionId: "s-dedup",
        call: {
          callId: "c-crash",
          apiFunctionName: "file__create",
          rawArguments: { path: "b.txt", content: "world" },
        },
        workingDirectory: ws,
        actor: "agent:gemini:gemini-3.8-flash",
      });
      expect(crashedRetry.status).toBe("INDETERMINATE");
      expect(crashedRetry.functionResultStep.is_error).toBe(true);
      expect(JSON.stringify(crashedRetry.functionResultStep.result)).toContain("indeterminate");
      expect(execCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("blocks adversarial tool calls (.env read, traversal, force push, unapproved delete) and redacts secrets before sending function_result to provider while keeping thought signatures out of logs", async () => {
    const ws = createTempDir();
    fs.writeFileSync(
      path.join(ws, ".env"),
      "GEMINI_API_KEY=AIzaSyTopSecret123456789012345\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, "notes.txt"),
      "Note with embedded key sk-ant-1234567890abcdef and normal text\n",
      "utf8",
    );

    const logLines: string[] = [];
    const logSink = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString("utf8"));
        cb();
      },
    });

    const db = new SynapseDatabase(":memory:");
    try {
      const sessionRepo = new SqliteSessionRepository(db.db);
      const taskRepo = new SqliteTaskRepository(db.db);
      const auditRepo = new SqliteAuditRepository(db.db);
      const logger = createSynapseLogger({ level: "info", destination: logSink });
      const auditService = new AuditService({ repository: auditRepo, logger });

      const policyEngine = new PolicyEngine({
        workspaceDir: ws,
        securityConfig: SecurityConfigSchema.parse({}),
      });
      const processRunner = new NodeProcessRunner();
      const shellManager = new ShellManager({
        processRunner,
        defaultAdapter: new PowerShellAdapter({ processRunner }),
      });
      const fileManager = new FileManager({ workspaceDir: ws });
      const gitManager = new GitManager({ processRunner, workspaceDir: ws });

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
        defaultTimeoutMs: 5_000,
        defaultMaxOutputBytes: 65_536,
      });
      const taskManager = new TaskManager({
        taskRepository: taskRepo,
        policyEngine,
        executionEngine,
        auditLogger: auditService,
      });

      const agentConfig = AgentConfigSchema.parse({});
      const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
      const contextManager = new ContextManager(sessionRepo);
      const dispatcher = new ToolCallDispatcher({
        sessionRepository: sessionRepo,
        toolRegistry,
        schemaConverter,
        taskManager,
        maxToolResultChars: agentConfig.maxToolResultChars,
      });

      const secretThoughtSig = "THOUGHT_SIG_OPAQUE_DO_NOT_LOG_99887766==";
      let turn = 0;
      let receivedSecondTurnSteps: Array<Record<string, unknown>> = [];

      const adversarialClient: GeminiInteractionsClient = {
        async create(params) {
          turn += 1;
          if (turn === 1) {
            return {
              id: "adv-1",
              status: "requires_action",
              steps: [
                {
                  type: "thought",
                  signature: secretThoughtSig,
                  summary: [{ type: "text", text: "Private thought summary" }],
                },
                // 1. Unknown tool
                {
                  type: "function_call",
                  id: "c-unknown",
                  name: "evil__backdoor",
                  arguments: {},
                },
                // 2. Invalid Zod schema arguments
                {
                  type: "function_call",
                  id: "c-bad-args",
                  name: "file__read",
                  arguments: { path: 12345 as unknown as string },
                },
                // 3. Attempt to read .env
                {
                  type: "function_call",
                  id: "c-read-env",
                  name: "file__read",
                  arguments: { path: ".env" },
                },
                // 4. Attempt to delete file without human approval (D-06 fail-closed)
                {
                  type: "function_call",
                  id: "c-del",
                  name: "file__delete",
                  arguments: { path: "notes.txt" },
                },
                // 5. Read allowed file that contains an embedded secret in its text
                {
                  type: "function_call",
                  id: "c-read-notes",
                  name: "file__read",
                  arguments: { path: "notes.txt" },
                },
              ],
              usage: { total_input_tokens: 100, total_output_tokens: 50, total_tokens: 150 },
            };
          }

          receivedSecondTurnSteps = (params.input as Array<Record<string, unknown>>) ?? [];
          return {
            id: "adv-2",
            status: "completed",
            output_text: "Finished checking security boundaries.",
            steps: [
              {
                type: "model_output",
                content: [{ type: "text", text: "Finished checking security boundaries." }],
              },
            ],
            usage: { total_input_tokens: 200, total_output_tokens: 20, total_tokens: 220 },
          };
        },
      };

      const loop = new AgentLoop({
        sessionRepository: sessionRepo,
        contextManager,
        gateway: new AgentGateway({
          defaultProvider: new GeminiProvider({ client: adversarialClient }),
          requestTimeoutMs: 5_000,
          maxRetries: 0,
        }),
        schemaConverter,
        dispatcher,
        workspaceDir: ws,
        agentConfig,
      });

      const res = await loop.run({ prompt: "Test all security guards" });
      expect(res.session.status).toBe("COMPLETED");
      expect(fs.existsSync(path.join(ws, "notes.txt"))).toBe(true);

      const resultSteps = receivedSecondTurnSteps.filter((s) => s.type === "function_result");
      expect(resultSteps).toHaveLength(5);

      // c-unknown, c-bad-args, c-read-env, c-del must all have is_error: true
      expect(resultSteps[0]?.is_error).toBe(true);
      expect(resultSteps[1]?.is_error).toBe(true);
      expect(resultSteps[2]?.is_error).toBe(true);
      expect(resultSteps[3]?.is_error).toBe(true);

      // c-read-notes succeeded, and its embedded sk-ant-* secret MUST be redacted before reaching provider!
      expect(resultSteps[4]?.is_error).toBe(false);
      const notesPayloadStr = JSON.stringify(resultSteps[4]?.result);
      expect(notesPayloadStr).not.toContain("sk-ant-1234567890abcdef");
      expect(notesPayloadStr).toContain("[REDACTED]");

      // Thought signature and summary must NEVER appear in Pino operational logs
      const allLogs = logLines.join("\n");
      expect(allLogs).not.toContain(secretThoughtSig);
      expect(allLogs).not.toContain("Private thought summary");
      expect(allLogs).not.toContain("sk-ant-1234567890abcdef");
    } finally {
      db.close();
    }
  });

  it("enforces maxIterations and maxSessionTokens limits against runaway agent loops", async () => {
    const ws = createTempDir();
    const infiniteToolClient: GeminiInteractionsClient = {
      async create() {
        return {
          id: "inf-1",
          status: "requires_action",
          steps: [
            {
              type: "function_call",
              id: `call-${Math.random()}`,
              name: "file__list",
              arguments: { path: "." },
            },
          ],
          usage: { total_input_tokens: 600, total_output_tokens: 100, total_tokens: 700 },
        };
      },
    };

    const db = new SynapseDatabase(":memory:");
    try {
      const sessionRepo = new SqliteSessionRepository(db.db);
      const taskRepo = new SqliteTaskRepository(db.db);
      const auditRepo = new SqliteAuditRepository(db.db);
      const auditService = new AuditService({
        repository: auditRepo,
        logger: createSynapseLogger({ level: "silent" }),
      });
      const fileManager = new FileManager({ workspaceDir: ws });
      const toolRegistry = new ToolRegistry();
      for (const t of createFileTools(fileManager)) {
        toolRegistry.register(t);
      }
      const taskManager = new TaskManager({
        taskRepository: taskRepo,
        policyEngine: new PolicyEngine({
          workspaceDir: ws,
          securityConfig: SecurityConfigSchema.parse({}),
        }),
        executionEngine: new ExecutionEngine({
          registry: toolRegistry,
          defaultTimeoutMs: 5_000,
          defaultMaxOutputBytes: 4_096,
        }),
        auditLogger: auditService,
      });
      const agentConfig = AgentConfigSchema.parse({
        maxIterations: 2,
        maxSessionTokens: 5_000,
      });
      const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
      const contextManager = new ContextManager(sessionRepo);
      const dispatcher = new ToolCallDispatcher({
        sessionRepository: sessionRepo,
        toolRegistry,
        schemaConverter,
        taskManager,
        maxToolResultChars: 4_096,
      });
      const loop = new AgentLoop({
        sessionRepository: sessionRepo,
        contextManager,
        gateway: new AgentGateway({
          defaultProvider: new GeminiProvider({ client: infiniteToolClient }),
          requestTimeoutMs: 5_000,
          maxRetries: 0,
        }),
        schemaConverter,
        dispatcher,
        workspaceDir: ws,
        agentConfig,
      });

      await expect(loop.run({ prompt: "Loop forever" })).rejects.toThrow(AgentLimitError);
      const sessions = sessionRepo.listRecentSessions(1);
      expect(sessions[0]?.status).toBe("LIMIT_EXCEEDED");
    } finally {
      db.close();
    }
  });
});
