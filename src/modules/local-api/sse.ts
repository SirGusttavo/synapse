import type http from "node:http";
import type { SynapseEventBus } from "../../kernel/events.js";
import { redactValue } from "../security/index.js";

/**
 * Lightweight Server-Sent Events (SSE) broker forwarding sanitized SynapseEventBus
 * updates in real time to local Workspace UI clients.
 */
export class SseBroker {
  private readonly clients = new Set<http.ServerResponse>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(eventBus: SynapseEventBus) {
    const forward = (eventName: string) => (payload: unknown) => {
      this.broadcast(eventName, redactValue(payload));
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
    );

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.writableEnded) {
          client.write(": heartbeat\n\n");
        }
      }
    }, 20_000);
    this.heartbeatTimer.unref();
  }

  public addClient(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.write(
      `event: connected\ndata: ${JSON.stringify({ connectedAt: new Date().toISOString() })}\n\n`,
    );

    this.clients.add(res);
    const cleanup = () => {
      this.clients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  public broadcast(eventName: string, payload: unknown): void {
    if (this.clients.size === 0) {
      return;
    }
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      if (!client.writableEnded) {
        client.write(frame);
      } else {
        this.clients.delete(client);
      }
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
    for (const client of this.clients) {
      if (!client.writableEnded) {
        client.end();
      }
    }
    this.clients.clear();
  }
}
