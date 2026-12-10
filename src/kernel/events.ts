import type {
  ExecutionProgressEvent,
  ProviderConfigRecord,
  WorkApprovalRecord,
} from "./stage3-types.js";
import type {
  DaemonStateRecord,
  DailyBriefingRecord,
  DiscoveredItemRecord,
  KnowledgeItemRecord,
  LearningGoalRecord,
  NotificationRecord,
  ScheduleRecord,
} from "./stage4-types.js";
import type {
  BrowserSessionRecord,
  ComputerUseActionRecord,
  LlmStreamChunkEvent,
  LongTermGoalRecord,
  MediaAssetRecord,
  ModelRouteDecision,
  SemanticIndexStatus,
  SystemDiagnosticReport,
  WindowsStartupStatus,
} from "./stage5-types.js";
import type {
  ObsidianExportResult,
  OperationalLifecycleEvent,
  ReviewVerdictRecord,
  RunReceiptRecord,
  WorkOrderRecord,
} from "./stage6-types.js";
import type {
  AiExecutionAccountingRecord,
  ModelRoutingDecision,
  OrchestrationHandoffRecord,
  OrchestrationRunRecord,
} from "./stage7-types.js";
import type { AuditEventRecord, TaskRecord } from "./types.js";
import type { MemoryEntryRecord, ProjectRecord, WorkEventRecord } from "./work-types.js";

export interface SynapseEventMap {
  "task:created": TaskRecord;
  "task:updated": TaskRecord;
  "audit:recorded": AuditEventRecord;
  "project:updated": ProjectRecord;
  "work:event": WorkEventRecord;
  "memory:updated": MemoryEntryRecord;
  "provider:updated": ProviderConfigRecord;
  "approval:updated": WorkApprovalRecord;
  "execution:progress": ExecutionProgressEvent;
  "daemon:updated": DaemonStateRecord;
  "schedule:updated": ScheduleRecord;
  "research:discovered": DiscoveredItemRecord;
  "knowledge:updated": KnowledgeItemRecord;
  "learning:updated": LearningGoalRecord;
  "briefing:created": DailyBriefingRecord;
  "notification:created": NotificationRecord;
  "router:routed": ModelRouteDecision;
  "llm:stream": LlmStreamChunkEvent;
  "media:updated": MediaAssetRecord;
  "semantic:indexed": SemanticIndexStatus;
  "computer-use:session": BrowserSessionRecord;
  "computer-use:action": ComputerUseActionRecord;
  "startup:updated": WindowsStartupStatus;
  "goal:updated": LongTermGoalRecord;
  "diagnostics:completed": SystemDiagnosticReport;
  "handoff:order_updated": WorkOrderRecord;
  "handoff:receipt_recorded": RunReceiptRecord;
  "handoff:verdict_recorded": ReviewVerdictRecord;
  "obsidian:synced": ObsidianExportResult;
  "operational:lifecycle": OperationalLifecycleEvent;
  "ai:routed": ModelRoutingDecision;
  "ai:executed": AiExecutionAccountingRecord;
  "orchestration:updated": OrchestrationRunRecord;
  "orchestration:handoff": OrchestrationHandoffRecord;
}

type EventListener<T> = (payload: T) => void;

export class SynapseEventBus {
  private readonly listeners = new Map<keyof SynapseEventMap, Set<EventListener<unknown>>>();
  private onListenerError?: (event: keyof SynapseEventMap, error: unknown) => void;

  public setErrorHandler(handler: (event: keyof SynapseEventMap, error: unknown) => void): void {
    this.onListenerError = handler;
  }

  public on<K extends keyof SynapseEventMap>(
    event: K,
    listener: EventListener<SynapseEventMap[K]>,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as EventListener<unknown>;
    set.add(wrapped);

    return () => {
      set?.delete(wrapped);
    };
  }

  public emit<K extends keyof SynapseEventMap>(event: K, payload: SynapseEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) {
      return;
    }
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch (error) {
        // Isolate faulty listeners so one broken bridge cannot abort other listeners or crash domain ops
        try {
          this.onListenerError?.(event, error);
        } catch {
          // Never allow error handler itself to throw back into emitter
        }
      }
    }
  }

  public clear(): void {
    this.listeners.clear();
  }
}
