import type http from "node:http";
import type { SynapseEventBus } from "../../kernel/events.js";
import { redactValue } from "../security/index.js";

const DEFAULT_REPLAY_BUFFER_SIZE = 500;

export interface SseBufferedEvent {
  id: number;
  eventName: string;
  timestamp: string;
  projectId: string | null;
  workOrderId: string | null;
  workItemId: string | null;
  payload: unknown;
}

export interface SseClientOptions {
  projectId?: string | null;
  workOrderId?: string | null;
  lastEventId?: number | null;
}

interface SseClientEntry {
  res: http.ServerResponse;
  projectId: string | null;
  workOrderId: string | null;
}

function extractScope(payload: unknown): {
  projectId: string | null;
  workOrderId: string | null;
  workItemId: string | null;
} {
  if (!payload || typeof payload !== "object") {
    return { projectId: null, workOrderId: null, workItemId: null };
  }
  const obj = payload as Record<string, unknown>;
  const projectId =
    typeof obj.projectId === "string" && obj.projectId.trim().length > 0
      ? obj.projectId.trim()
      : null;
  const workOrderId =
    typeof obj.workOrderId === "string" && obj.workOrderId.trim().length > 0
      ? obj.workOrderId.trim()
      : typeof obj.orderId === "string" && obj.orderId.trim().length > 0
        ? obj.orderId.trim()
        : null;
  const workItemId =
    typeof obj.workItemId === "string" && obj.workItemId.trim().length > 0
      ? obj.workItemId.trim()
      : typeof obj.workId === "string" && obj.workId.trim().length > 0
        ? obj.workId.trim()
        : typeof obj.rootWorkId === "string" && obj.rootWorkId.trim().length > 0
          ? obj.rootWorkId.trim()
          : null;
  return { projectId, workOrderId, workItemId };
}

function matchesClientScope(
  client: Pick<SseClientEntry, "projectId" | "workOrderId">,
  event: Pick<SseBufferedEvent, "projectId" | "workOrderId">,
): boolean {
  if (client.projectId && event.projectId !== client.projectId) {
    return false;
  }
  if (client.workOrderId && event.workOrderId !== client.workOrderId) {
    return false;
  }
  return true;
}

function formatSseFrame(id: number, eventName: string, payload: unknown): string {
  return `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Replay-capable, project-scoped Server-Sent Events (SSE) broker forwarding sanitized
 * SynapseEventBus updates in real time to local Workspace UI and operational API clients.
 * Transient SSE frames complement (and never replace) SQLite persisted state.
 */
export class SseBroker {
  private readonly clients = new Set<SseClientEntry>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly replayBuffer: SseBufferedEvent[] = [];
  private readonly maxBufferSize: number;
  private readonly heartbeatTimer: NodeJS.Timeout;
  private seq = 0;

  constructor(eventBus: SynapseEventBus, maxBufferSize = DEFAULT_REPLAY_BUFFER_SIZE) {
    this.maxBufferSize = Math.max(10, maxBufferSize);
    const forward = (eventName: string) => (payload: unknown) => {
      this.broadcast(eventName, payload);
    };

    this.unsubscribers.push(
      eventBus.on("execution:progress", forward("execution:progress")),
      eventBus.on("work:event", forward("work:event")),
      eventBus.on("project:updated", forward("project:updated")),
      eventBus.on("memory:updated", forward("memory:updated")),
      eventBus.on("provider:updated", forward("provider:updated")),
      eventBus.on("approval:updated", forward("approval:updated")),
      eventBus.on("audit:recorded", forward("audit:recorded")),
      eventBus.on("daemon:updated", forward("daemon:updated")),
      eventBus.on("schedule:updated", forward("schedule:updated")),
      eventBus.on("research:discovered", forward("research:discovered")),
      eventBus.on("knowledge:updated", forward("knowledge:updated")),
      eventBus.on("learning:updated", forward("learning:updated")),
      eventBus.on("briefing:created", forward("briefing:created")),
      eventBus.on("notification:created", forward("notification:created")),
      eventBus.on("router:routed", forward("router:routed")),
      eventBus.on("llm:stream", forward("llm:stream")),
      eventBus.on("media:updated", forward("media:updated")),
      eventBus.on("semantic:indexed", forward("semantic:indexed")),
      eventBus.on("computer-use:session", forward("computer-use:session")),
      eventBus.on("computer-use:action", forward("computer-use:action")),
      eventBus.on("startup:updated", forward("startup:updated")),
      eventBus.on("goal:updated", forward("goal:updated")),
      eventBus.on("diagnostics:completed", forward("diagnostics:completed")),
      eventBus.on("handoff:order_updated", forward("handoff:order_updated")),
      eventBus.on("handoff:receipt_recorded", forward("handoff:receipt_recorded")),
      eventBus.on("handoff:verdict_recorded", forward("handoff:verdict_recorded")),
      eventBus.on("obsidian:synced", forward("obsidian:synced")),
      eventBus.on("operational:lifecycle", forward("operational:lifecycle")),
      eventBus.on("ai:routed", forward("ai:routed")),
      eventBus.on("ai:executed", forward("ai:executed")),
      eventBus.on("orchestration:updated", forward("orchestration:updated")),
      eventBus.on("orchestration:handoff", forward("orchestration:handoff")),
    );

    this.heartbeatTimer = setInterval(() => {
      for (const entry of [...this.clients]) {
        if (!entry.res.writableEnded) {
          this.safeWrite(entry, ": heartbeat\n\n");
        } else {
          this.clients.delete(entry);
        }
      }
    }, 20_000);
    this.heartbeatTimer.unref();
  }

  private safeWrite(entry: SseClientEntry, chunk: string): boolean {
    if (entry.res.writableEnded) {
      this.clients.delete(entry);
      return false;
    }
    try {
      entry.res.write(chunk);
      return true;
    } catch {
      this.clients.delete(entry);
      try {
        entry.res.end();
      } catch {
        // Ignore secondary close error on dead socket
      }
      return false;
    }
  }

  public getLatestEventId(): number {
    return this.seq;
  }

  public getReplayEvents(params: {
    afterEventId: number;
    projectId?: string | null;
    workOrderId?: string | null;
    limit?: number;
  }): {
    events: SseBufferedEvent[];
    latestEventId: number;
    resyncRequired: boolean;
  } {
    const oldestId = this.replayBuffer[0]?.id ?? this.seq + 1;
    const resyncRequired =
      params.afterEventId > this.seq ||
      (this.replayBuffer.length > 0 && params.afterEventId < oldestId - 1);

    const limit = Math.max(1, Math.min(params.limit ?? 200, this.maxBufferSize));
    const scope = {
      projectId: params.projectId ?? null,
      workOrderId: params.workOrderId ?? null,
    };

    const events = this.replayBuffer
      .filter((ev) => ev.id > params.afterEventId && matchesClientScope(scope, ev))
      .slice(0, limit);

    return {
      events,
      latestEventId: this.seq,
      resyncRequired,
    };
  }

  public addClient(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    options: SseClientOptions = {},
  ): void {
    const projectId = options.projectId?.trim() || null;
    const workOrderId = options.workOrderId?.trim() || null;

    // Resolve Last-Event-ID from standard HTTP header or query param
    let lastEventId: number | null =
      typeof options.lastEventId === "number" &&
      Number.isInteger(options.lastEventId) &&
      options.lastEventId >= 0
        ? options.lastEventId
        : null;
    if (lastEventId === null) {
      const hdr = req.headers["last-event-id"];
      if (typeof hdr === "string" && /^\d+$/.test(hdr.trim())) {
        lastEventId = Number.parseInt(hdr.trim(), 10);
      }
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");

    const entry: SseClientEntry = { res, projectId, workOrderId };
    this.clients.add(entry);

    const cleanup = () => {
      this.clients.delete(entry);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);

    const connectedPayload = {
      connectedAt: new Date().toISOString(),
      latestEventId: this.seq,
      projectId,
      workOrderId,
    };
    this.safeWrite(
      entry,
      `id: ${this.seq}\nevent: connected\ndata: ${JSON.stringify(connectedPayload)}\n\n`,
    );

    if (lastEventId !== null) {
      const replay = this.getReplayEvents({
        afterEventId: lastEventId,
        projectId,
        workOrderId,
      });
      if (replay.resyncRequired) {
        this.safeWrite(
          entry,
          `id: ${this.seq}\nevent: resync_required\ndata: ${JSON.stringify({
            requestedAfterEventId: lastEventId,
            latestEventId: replay.latestEventId,
            reason:
              "Requested Last-Event-ID is outside the transient replay buffer; reload persisted state via REST API",
          })}\n\n`,
        );
      }
      for (const ev of replay.events) {
        if (!this.safeWrite(entry, formatSseFrame(ev.id, ev.eventName, ev.payload))) {
          break;
        }
      }
    }
  }

  public broadcast(eventName: string, payload: unknown): void {
    const id = ++this.seq;
    const redacted = redactValue(payload);
    const scope = extractScope(redacted);
    const buffered: SseBufferedEvent = {
      id,
      eventName,
      timestamp: new Date().toISOString(),
      projectId: scope.projectId,
      workOrderId: scope.workOrderId,
      workItemId: scope.workItemId,
      payload: redacted,
    };

    this.replayBuffer.push(buffered);
    if (this.replayBuffer.length > this.maxBufferSize) {
      this.replayBuffer.shift();
    }

    if (this.clients.size === 0) {
      return;
    }

    const frame = formatSseFrame(id, eventName, redacted);
    for (const entry of [...this.clients]) {
      if (!matchesClientScope(entry, buffered)) {
        continue;
      }
      this.safeWrite(entry, frame);
    }
  }

  public clientCount(): number {
    return this.clients.size;
  }

  public close(): void {
    clearInterval(this.heartbeatTimer);
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    for (const entry of [...this.clients]) {
      if (!entry.res.writableEnded) {
        try {
          entry.res.end();
        } catch {
          // Ignore close error
        }
      }
    }
    this.clients.clear();
  }
}
