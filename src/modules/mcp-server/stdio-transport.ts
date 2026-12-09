import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { JsonRpcRequest, JsonRpcResponse, SynapseMcpServer } from "./server.js";

const MAX_LINE_BYTES = 2 * 1024 * 1024;

export interface McpStdioTransportOptions {
  server: SynapseMcpServer;
  input?: Readable;
  output?: Writable;
  onError?: (err: unknown) => void;
}

/**
 * Newline-delimited JSON-RPC 2.0 STDIO transport conforming to MCP STDIO specification.
 * Writes ONLY valid JSON-RPC frames to stdout (diagnostics/logs must go to stderr or silent).
 */
export class McpStdioTransport {
  private readonly server: SynapseMcpServer;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly onError?: (err: unknown) => void;
  private rl: readline.Interface | null = null;
  private closed = false;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(options: McpStdioTransportOptions) {
    this.server = options.server;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.onError = options.onError;
  }

  public start(): Promise<void> {
    return new Promise((resolve) => {
      this.rl = readline.createInterface({
        input: this.input,
        crlfDelay: Number.POSITIVE_INFINITY,
      });

      this.rl.on("line", (line) => {
        const task = this.processLine(line).finally(() => {
          this.inFlight.delete(task);
        });
        this.inFlight.add(task);
      });

      this.rl.on("close", () => {
        void Promise.allSettled([...this.inFlight]).finally(() => {
          this.closed = true;
          resolve();
        });
      });
    });
  }

  public stop(): void {
    this.closed = true;
    this.rl?.close();
    this.rl = null;
  }

  private writeResponse(response: JsonRpcResponse): void {
    if (this.closed) {
      return;
    }
    this.output.write(`${JSON.stringify(response)}\n`);
  }

  private async processLine(rawLine: string): Promise<void> {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }
    if (Buffer.byteLength(trimmed, "utf8") > MAX_LINE_BYTES) {
      this.writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "MCP JSON-RPC frame exceeds 2 MiB limit" },
      });
      return;
    }

    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      this.writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      });
      return;
    }

    try {
      const response = await this.server.handleMessage(parsed);
      if (response) {
        this.writeResponse(response);
      }
    } catch (error) {
      this.onError?.(error);
      this.writeResponse({
        jsonrpc: "2.0",
        id: parsed?.id ?? null,
        error: { code: -32603, message: "Internal MCP transport error" },
      });
    }
  }
}
