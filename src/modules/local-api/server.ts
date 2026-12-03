import http from "node:http";
import type { AddressInfo } from "node:net";
import { LocalApiError } from "../../kernel/errors.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import { handleApiRoute } from "./routes.js";
import { LocalApiSecurity, sendError } from "./security.js";
import { SseBroker } from "./sse.js";

export interface UiAssetResponse {
  contentType: string;
  body: string;
  isHtml?: boolean;
}

export type UiAssetResolver = (pathname: string, csrfToken: string) => UiAssetResponse | null;

export interface LocalApiServerOptions {
  runtime: SynapseRuntime;
  port?: number;
  sessionToken?: string;
  csrfToken?: string;
  resolveUiAsset?: UiAssetResolver;
}

/**
 * Local-only HTTP + SSE application boundary bound strictly to `127.0.0.1`.
 * Enforces loopback Host validation, Origin restriction, HttpOnly session cookie / Bearer auth,
 * CSRF token protection on mutations, and zero direct SQLite exposure.
 */
export class LocalApiServer {
  public readonly security: LocalApiSecurity;
  private readonly runtime: SynapseRuntime;
  private readonly requestedPort: number;
  private readonly resolveUiAsset?: UiAssetResolver;
  private readonly sseBroker: SseBroker;
  private server: http.Server | null = null;
  private boundPort = 0;

  constructor(options: LocalApiServerOptions) {
    this.runtime = options.runtime;
    this.requestedPort = options.port ?? 4789;
    this.resolveUiAsset = options.resolveUiAsset;
    this.security = new LocalApiSecurity({
      sessionToken: options.sessionToken,
      csrfToken: options.csrfToken,
    });
    this.sseBroker = new SseBroker(this.runtime.eventBus);
  }

  public get port(): number {
    return this.boundPort;
  }

  public get url(): string {
    return `http://127.0.0.1:${this.boundPort}`;
  }

  public async start(): Promise<{ url: string; port: number }> {
    if (this.server) {
      return { url: this.url, port: this.boundPort };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Strictly bind to loopback 127.0.0.1 — never expose on 0.0.0.0 by default
      server.listen(this.requestedPort, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo;
        this.boundPort = addr.port;
        resolve();
      });
    });

    return { url: this.url, port: this.boundPort };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
      const isApi = url.pathname.startsWith("/api/");

      if (isApi) {
        this.security.applySecurityHeaders(res, false);
        this.security.authenticateApiRequest(req, this.boundPort);
        await handleApiRoute(req, res, url, this.runtime, this.sseBroker);
        return;
      }

      // Non-API UI routes: still strictly enforce loopback Host header!
      this.security.assertLoopbackHost(req, this.boundPort);
      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        throw new LocalApiError("Method not allowed", 405);
      }

      const asset = this.resolveUiAsset?.(url.pathname, this.security.csrfToken);
      if (!asset) {
        this.security.applySecurityHeaders(res, false);
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Not Found");
        return;
      }

      this.security.applySecurityHeaders(res, Boolean(asset.isHtml));
      if (asset.isHtml) {
        // Issue HttpOnly SameSite=Strict session cookie to local browser shell
        res.setHeader("Set-Cookie", this.security.buildSessionCookieHeader());
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", asset.contentType);
      res.end(asset.body);
    } catch (error) {
      if (!res.headersSent) {
        this.security.applySecurityHeaders(res, false);
        sendError(res, error);
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  public async close(): Promise<void> {
    this.sseBroker.close();
    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}
