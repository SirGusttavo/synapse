import crypto from "node:crypto";
import type {
  AgentStepRecord,
  ISessionRepository,
} from "../../storage/repositories/session-repository.js";
import { redactText, redactValue } from "../security/redactor.js";
import type {
  AgentProtocolStep,
  FunctionResultProtocolStep,
  UserInputProtocolStep,
} from "./types.js";

export interface ContextWindowResult {
  steps: AgentProtocolStep[];
  totalCycles: number;
  includedCycles: number;
  truncatedCycles: number;
  estimatedChars: number;
}

export function buildDefaultSystemInstruction(workspaceDir: string): string {
  return [
    "You are an AI engineering agent operating through SYNAPSE (Universal AI Agent Execution & Orchestration Platform).",
    `Authorized workspace root: ${workspaceDir}`,
    "Guidelines:",
    "1. Prefer typed file tools (file__list, file__read, file__create, file__edit, file__search, file__move, file__delete) and typed git tools (git__status, git__diff, git__log, git__branch, git__tag, git__init, git__clone, git__checkout, git__add, git__commit, git__pull, git__push, git__merge) over shell__exec.",
    "2. Stay strictly within the authorized workspace and never attempt to access .env files, private keys or credentials.",
    "3. All tool calls are validated by SYNAPSE Security Layer; if an operation is denied or requires human approval, respect the decision and explain clearly.",
  ].join("\n");
}

/**
 * Sanitizes protocol steps before persistence and stateless re-transmission.
 * CRITICAL: Never alters `thought.signature` or `call_id` / `id` protocol tokens,
 * while strictly redacting user text, tool arguments and tool results.
 */
function sanitizeProtocolStepForStorage(step: AgentProtocolStep): AgentProtocolStep {
  switch (step.type) {
    case "user_input":
      return {
        type: "user_input",
        content: step.content.map((block) => ({
          type: "text",
          text: redactText(block.text),
        })),
      };

    case "provider_state":
      // Preserve opaque provider state (e.g., cryptographic reasoning signatures) byte-for-byte without regex redaction
      return {
        type: "provider_state",
        provider: step.provider,
        stateType: step.stateType,
        payload: structuredClone(step.payload),
      };

    case "thought":
      // Legacy Phase 3 thought step: preserve cryptographic signature byte-for-byte without regex redaction
      return {
        type: "thought",
        ...(step.signature !== undefined ? { signature: step.signature } : {}),
        ...(step.summary !== undefined ? { summary: step.summary } : {}),
      };

    case "function_call":
      return {
        type: "function_call",
        id: step.id,
        name: step.name,
        arguments: redactValue(step.arguments) as Record<string, unknown>,
      };

    case "function_result":
      return {
        type: "function_result",
        call_id: step.call_id,
        ...(step.name !== undefined ? { name: step.name } : {}),
        ...(step.is_error !== undefined ? { is_error: step.is_error } : {}),
        result:
          typeof step.result === "string"
            ? redactText(step.result)
            : (redactValue(step.result) as Record<string, unknown>),
      };

    case "model_output":
      return {
        type: "model_output",
        content: step.content.map((block) => ({
          type: "text",
          text: redactText(block.text),
        })),
      };
  }
}

export class ContextManager {
  private readonly sessionRepository: ISessionRepository;

  constructor(sessionRepository: ISessionRepository) {
    this.sessionRepository = sessionRepository;
  }

  private getNextSequenceAndCycle(sessionId: string): {
    nextSequence: number;
    lastCycleId: number;
  } {
    const existing = this.sessionRepository.listSessionSteps(sessionId);
    if (existing.length === 0) {
      return { nextSequence: 1, lastCycleId: 0 };
    }
    const last = existing[existing.length - 1];
    return {
      nextSequence: (last?.sequence ?? 0) + 1,
      lastCycleId: last?.cycleId ?? 0,
    };
  }

  public startNewCycleWithUserInput(sessionId: string, promptText: string): number {
    const { nextSequence, lastCycleId } = this.getNextSequenceAndCycle(sessionId);
    const cycleId = lastCycleId + 1;

    const rawStep: UserInputProtocolStep = {
      type: "user_input",
      content: [{ type: "text", text: promptText }],
    };
    const sanitized = sanitizeProtocolStepForStorage(rawStep);
    const payloadJson = JSON.stringify(sanitized);

    this.sessionRepository.appendSteps([
      {
        id: crypto.randomUUID(),
        sessionId,
        sequence: nextSequence,
        cycleId,
        stepType: "user_input",
        payloadJson,
        estimatedChars: payloadJson.length,
        createdAt: new Date().toISOString(),
      },
    ]);

    return cycleId;
  }

  public appendProtocolSteps(
    sessionId: string,
    cycleId: number,
    steps: readonly AgentProtocolStep[],
  ): void {
    if (steps.length === 0) {
      return;
    }

    const { nextSequence } = this.getNextSequenceAndCycle(sessionId);
    const now = new Date().toISOString();
    const records: AgentStepRecord[] = [];

    for (let i = 0; i < steps.length; i += 1) {
      const rawStep = steps[i];
      if (!rawStep) {
        continue;
      }
      const sanitized = sanitizeProtocolStepForStorage(rawStep);
      const payloadJson = JSON.stringify(sanitized);

      records.push({
        id: crypto.randomUUID(),
        sessionId,
        sequence: nextSequence + i,
        cycleId,
        stepType: sanitized.type,
        payloadJson,
        estimatedChars: payloadJson.length,
        createdAt: now,
      });
    }

    this.sessionRepository.appendSteps(records);
  }

  public appendFunctionResults(
    sessionId: string,
    cycleId: number,
    results: readonly FunctionResultProtocolStep[],
  ): void {
    this.appendProtocolSteps(sessionId, cycleId, results);
  }

  /**
   * Reconciles any cycle that was interrupted after persisting `function_call` steps
   * but before all matching `function_result` steps were persisted.
   * Recovers completed tool results from `agent_tool_calls` when available, or synthesizes
   * an explicit `indeterminate` error result so stateless protocol invariants are preserved.
   */
  public reconcileInterruptedCycles(sessionId: string): number {
    const allRecords = this.sessionRepository.listSessionSteps(sessionId);
    if (allRecords.length === 0) {
      return 0;
    }

    const cyclesMap = new Map<number, AgentStepRecord[]>();
    for (const rec of allRecords) {
      let list = cyclesMap.get(rec.cycleId);
      if (!list) {
        list = [];
        cyclesMap.set(rec.cycleId, list);
      }
      list.push(rec);
    }

    let repairedCount = 0;
    for (const [cycleId, records] of cyclesMap.entries()) {
      const functionCalls: Array<{ id: string; name: string }> = [];
      const answeredCallIds = new Set<string>();

      for (const rec of records) {
        const parsed = JSON.parse(rec.payloadJson) as AgentProtocolStep;
        if (parsed.type === "function_call") {
          functionCalls.push({ id: parsed.id, name: parsed.name });
        } else if (parsed.type === "function_result") {
          answeredCallIds.add(parsed.call_id);
        }
      }

      const missingResults: FunctionResultProtocolStep[] = [];
      for (const call of functionCalls) {
        if (answeredCallIds.has(call.id)) {
          continue;
        }

        const persistedCall = this.sessionRepository.findToolCall(sessionId, call.id);
        if (
          persistedCall &&
          persistedCall.status !== "IN_PROGRESS" &&
          persistedCall.status !== "INDETERMINATE" &&
          persistedCall.sanitizedResultJson !== null
        ) {
          missingResults.push({
            type: "function_result",
            call_id: call.id,
            name: call.name,
            is_error: persistedCall.isError,
            result: JSON.parse(persistedCall.sanitizedResultJson) as Record<string, unknown>,
          });
        } else {
          missingResults.push({
            type: "function_result",
            call_id: call.id,
            name: call.name,
            is_error: true,
            result: {
              status: "indeterminate",
              error:
                "Tool call was interrupted before completion and locked against automatic re-execution.",
            },
          });
        }
      }

      if (missingResults.length > 0) {
        this.appendFunctionResults(sessionId, cycleId, missingResults);
        repairedCount += missingResults.length;
      }
    }

    return repairedCount;
  }

  /**
   * Builds the stateless `input` step array for the Interactions API while enforcing
   * a character budget. Truncates only at whole-cycle (`cycleId`) boundaries so that
   * `thought`, `function_call` and `function_result` sequences are never orphaned.
   */
  public buildContextWindow(sessionId: string, maxContextChars: number): ContextWindowResult {
    const allRecords = this.sessionRepository.listSessionSteps(sessionId);
    if (allRecords.length === 0) {
      return {
        steps: [],
        totalCycles: 0,
        includedCycles: 0,
        truncatedCycles: 0,
        estimatedChars: 0,
      };
    }

    const cyclesMap = new Map<number, AgentStepRecord[]>();
    for (const rec of allRecords) {
      let list = cyclesMap.get(rec.cycleId);
      if (!list) {
        list = [];
        cyclesMap.set(rec.cycleId, list);
      }
      list.push(rec);
    }

    const cycleIds = [...cyclesMap.keys()].sort((a, b) => a - b);
    const totalCycles = cycleIds.length;

    const cycleCharCost = (cId: number): number =>
      (cyclesMap.get(cId) ?? []).reduce((sum, r) => sum + r.estimatedChars, 0);

    const selectedCycleIds = new Set<number>();
    let usedChars = 0;

    // 1. Always include the latest (active) cycle in full so active function_call/thought continuity is never broken
    const latestCycleId = cycleIds[cycleIds.length - 1];
    if (latestCycleId !== undefined) {
      selectedCycleIds.add(latestCycleId);
      usedChars += cycleCharCost(latestCycleId);
    }

    // 2. Include older complete cycles from most recent backward while within budget
    for (let i = cycleIds.length - 2; i >= 0; i -= 1) {
      const cId = cycleIds[i];
      if (cId === undefined) {
        continue;
      }
      const cost = cycleCharCost(cId);
      if (usedChars + cost <= maxContextChars) {
        selectedCycleIds.add(cId);
        usedChars += cost;
      } else {
        break;
      }
    }

    const orderedSelectedCycles = cycleIds.filter((id) => selectedCycleIds.has(id));
    const steps: AgentProtocolStep[] = [];

    for (const cId of orderedSelectedCycles) {
      const cycleRecords = cyclesMap.get(cId) ?? [];
      for (const rec of cycleRecords) {
        steps.push(JSON.parse(rec.payloadJson) as AgentProtocolStep);
      }
    }

    return {
      steps,
      totalCycles,
      includedCycles: orderedSelectedCycles.length,
      truncatedCycles: totalCycles - orderedSelectedCycles.length,
      estimatedChars: usedChars,
    };
  }
}
