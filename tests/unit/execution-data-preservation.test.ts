import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentConfigSchema, SecurityConfigSchema } from "../../src/config/index.js";
import { SynapseEventBus } from "../../src/kernel/events.js";
import {
  AgentGateway,
  AgentLoop,
  ContextManager,
  GeminiProvider,
  ToolCallDispatcher,
  ToolSchemaConverter,
} from "../../src/modules/agent-gateway/index.js";
import { AuditService, createSynapseLogger } from "../../src/modules/audit/index.js";
import { ExecutionEngine, ToolRegistry } from "../../src/modules/execution-engine/index.js";
import { createFileTools, FileManager } from "../../src/modules/file-manager/index.js";
import {
  createDefaultOperationPolicyRegistry,
  PolicyEngine,
} from "../../src/modules/security/index.js";
import { TaskManager } from "../../src/modules/task-manager/index.js";
import {
  SqliteAuditRepository,
  SqliteSessionRepository,
  SqliteTaskRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempWorkspace(prefix = "synapse-data-preserve-"): string {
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

describe("ExecutionResult.data preservation, sanitization and size bounding", () => {
  it("redacts secrets inside ExecutionResult.data in ExecutionEngine and preserves structured data through ToolCallDispatcher -> AgentLoop", async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws, "hello.txt"), "hello world", "utf8");

    const db = new SynapseDatabase(":memory:");
    const eventBus = new SynapseEventBus();
    const logger = createSynapseLogger({ level: "silent" });
    const taskRepository = new SqliteTaskRepository(db.db);
    const auditService = new AuditService({
      repository: new SqliteAuditRepository(db.db),
      logger,
      eventBus,
    });
    const sessionRepository = new SqliteSessionRepository(db.db);

    const policyRegistry = createDefaultOperationPolicyRegistry();
    policyRegistry.register({
      id: "test:structured",
      supports: (req) => req.toolName === "system.inspect_structured",
      isMutating: () => false,
      classify: () => ({
        level: "AUTO",
        reasons: ["Test structured tool"],
        detectedRisks: [],
      }),
    });

    const policyEngine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      registry: policyRegistry,
    });

    const toolRegistry = new ToolRegistry();
    for (const t of createFileTools(new FileManager({ workspaceDir: ws }))) {
      toolRegistry.register(t);
    }

    const fakeJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.FakeSigValue1234567890";
    const fakePem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEYBODY11111111111111111111\n-----END RSA PRIVATE KEY-----";

    toolRegistry.register({
      name: "system.inspect_structured",
      description: "Returns structured data including sensitive values and optional large payloads",
      category: "system",
      defaultPermission: "AUTO",
      inputSchema: z.object({ mode: z.enum(["normal", "oversized"]) }),
      async execute(rawInput) {
        const input = rawInput as { mode: "normal" | "oversized" };
        if (input.mode === "oversized") {
          return {
            status: "completed",
            exitCode: 0,
            stdout: "ok",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            durationMs: 1,
            data: {
              hugeList: "X".repeat(5_000),
            },
          };
        }
        return {
          status: "completed",
          exitCode: 0,
          stdout: "inspected",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: 1,
          data: {
            project: "synapse",
            count: 3,
            apiKey: "should-be-redacted-by-key",
            embeddedJwt: `session=${fakeJwt}`,
            embeddedPem: fakePem,
            nested: { ok: true, items: ["a", "b"] },
          },
        };
      },
    });

    const executionEngine = new ExecutionEngine({
      registry: toolRegistry,
      defaultTimeoutMs: 5_000,
      defaultMaxOutputBytes: 65_536,
    });

    const taskManager = new TaskManager({
      taskRepository,
      policyEngine,
      executionEngine,
      auditLogger: auditService,
      eventBus,
    });

    const schemaConverter = new ToolSchemaConverter(toolRegistry.list());
    const contextManager = new ContextManager(sessionRepository);
    const dispatcher = new ToolCallDispatcher({
      sessionRepository,
      toolRegistry,
      schemaConverter,
      taskManager,
      maxToolResultChars: 512,
    });

    const sentInputs: unknown[] = [];
    let turn = 0;

    const provider = new GeminiProvider({
      client: {
        async create(params) {
          turn += 1;
          sentInputs.push(params.input);

          if (turn === 1) {
            return {
              id: "i-1",
              status: "requires_action",
              steps: [
                {
                  type: "function_call",
                  id: "call-struct-normal",
                  name: "system__inspect_structured",
                  arguments: { mode: "normal" },
                },
                {
                  type: "function_call",
                  id: "call-struct-big",
                  name: "system__inspect_structured",
                  arguments: { mode: "oversized" },
                },
              ],
              usage: { total_input_tokens: 20, total_output_tokens: 10, total_tokens: 30 },
            };
          }

          return {
            id: "i-2",
            status: "completed",
            output_text: "Structured data received cleanly.",
            steps: [
              {
                type: "model_output",
                content: [{ type: "text", text: "Structured data received cleanly." }],
              },
            ],
            usage: { total_input_tokens: 30, total_output_tokens: 10, total_tokens: 40 },
          };
        },
      },
    });

    const gateway = new AgentGateway({
      defaultProvider: provider,
      requestTimeoutMs: 5_000,
      maxRetries: 0,
      isPaidAllowed: () => true,
    });

    const agentLoop = new AgentLoop({
      sessionRepository,
      contextManager,
      gateway,
      schemaConverter,
      dispatcher,
      workspaceDir: ws,
      agentConfig: AgentConfigSchema.parse({ maxToolResultChars: 512 }),
    });

    const dispatchedOutcomes: Array<{ callId: string; structuredData?: Record<string, unknown> }> =
      [];

    try {
      const result = await agentLoop.run({
        prompt: "Inspect structured tool outputs",
        onToolCallDispatched: ({ callId, outcome }) => {
          dispatchedOutcomes.push({ callId, structuredData: outcome.structuredData });
        },
      });

      expect(result.session.status).toBe("COMPLETED");
      expect(dispatchedOutcomes).toHaveLength(2);

      // 1. Normal structured data preserved AND all secrets redacted
      const normalData = dispatchedOutcomes[0]?.structuredData;
      expect(normalData).toEqual({
        project: "synapse",
        count: 3,
        apiKey: "[REDACTED]",
        embeddedJwt: "session=[REDACTED]",
        embeddedPem: "[REDACTED]",
        nested: { ok: true, items: ["a", "b"] },
      });

      // 2. Oversized structured data bounded cleanly against maxToolResultChars
      const oversizedData = dispatchedOutcomes[1]?.structuredData;
      expect(oversizedData?._truncated).toBe(true);
      expect(typeof oversizedData?.originalChars).toBe("number");
      expect((oversizedData?.originalChars as number) > 512).toBe(true);

      // 3. Verify Turn 2 function_result steps sent to the model include sanitized structured data
      const turn2Steps = sentInputs[1] as Array<Record<string, unknown>>;
      const normalFnRes = turn2Steps.find((s) => s.call_id === "call-struct-normal")
        ?.result as Record<string, unknown>;
      const oversizedFnRes = turn2Steps.find((s) => s.call_id === "call-struct-big")
        ?.result as Record<string, unknown>;

      expect(normalFnRes.data).toEqual(normalData);
      expect(JSON.stringify(normalFnRes)).not.toContain(fakeJwt);
      expect(JSON.stringify(normalFnRes)).not.toContain("MIIEFAKEKEYBODY");
      expect(JSON.stringify(normalFnRes)).not.toContain("should-be-redacted-by-key");

      expect(oversizedFnRes.truncated).toBe(true);
      expect(oversizedFnRes.dataTruncated).toBe(true);
      expect((oversizedFnRes.data as Record<string, unknown>)._truncated).toBe(true);

      // 4. Persisted SQLite tool_call row also never stores raw secrets
      const persisted = sessionRepository.findToolCall(result.session.id, "call-struct-normal");
      expect(persisted?.sanitizedResultJson).not.toContain(fakeJwt);
      expect(persisted?.sanitizedResultJson).not.toContain("MIIEFAKEKEYBODY");
      expect(persisted?.sanitizedResultJson).toContain('"project":"synapse"');
    } finally {
      db.close();
    }
  });
});
