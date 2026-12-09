import http from "node:http";
import type { AddressInfo } from "node:net";
import { LocalApiError } from "../../kernel/errors.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import { handleApiRoute } from "./routes.js";
import {
  type LocalApiAuthContext,
  LocalApiSecurity,
  readJsonBody,
  sendError,
  sendJson,
} from "./security.js";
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
  /** Server-side ActorRegistry principal bound to authenticated sessions on this server (default: 'human-owner'). */
  boundActorId?: string;
  resolveUiAsset?: UiAssetResolver;
}

const UNAUTHENTICATED_LOCK_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>SYNAPSE — Authentication Required</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:40px;max-width:540px;margin:0 auto;">
  <h1>SYNAPSE Local Workspace</h1>
  <p>Authentication is required. Open the workspace using the single-use launch URL printed by <code>synapse ui</code>.</p>
</body>
</html>`;

/**
 * Local-only HTTP + SSE application boundary bound strictly to `127.0.0.1`.
 * Enforces loopback Host validation, Origin restriction, single-use bootstrap token exchange
 * into HttpOnly SameSite=Strict session cookie, server-side ActorPrincipal binding,
 * CSRF token protection on mutations, and zero direct SQLite exposure.
 */
export class LocalApiServer {
  public readonly security: LocalApiSecurity;
  private readonly runtime: SynapseRuntime;
  private readonly requestedPort: number;
  private readonly boundActorId: string;
  private readonly resolveUiAsset?: UiAssetResolver;
  private readonly sseBroker: SseBroker;
  private server: http.Server | null = null;
  private boundPort = 0;

  constructor(options: LocalApiServerOptions) {
    this.runtime = options.runtime;
    this.requestedPort = options.port ?? 4789;
    this.boundActorId = options.boundActorId?.trim() || "human-owner";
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

  /**
   * Issues a single-use loopback bootstrap URL (`/auth/exchange?token=...`) for opening the local Workspace UI.
   */
  public createBootstrapUrl(ttlMs?: number): string {
    const token = this.security.issueBootstrapToken(ttlMs);
    return `${this.url}/auth/exchange?token=${encodeURIComponent(token)}`;
  }

  public async start(): Promise<{ url: string; port: number; bootstrapUrl: string }> {
    if (this.server) {
      return { url: this.url, port: this.boundPort, bootstrapUrl: this.createBootstrapUrl() };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Strictly bind to loopback 127.0.0.1 — never expose on 0.0.0.0 by default
      server.listen(this.requestedPort, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo;
        this.boundPort = addr.port;
        this.server = server;
        resolve();
      });
    });

    return { url: this.url, port: this.boundPort, bootstrapUrl: this.createBootstrapUrl() };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
      const method = (req.method ?? "GET").toUpperCase();

      // One-time bootstrap token exchange -> sets HttpOnly SameSite=Strict session cookie once
      if (url.pathname === "/auth/exchange") {
        this.security.assertLoopbackHost(req, this.boundPort);
        this.security.assertAllowedOrigin(req, this.boundPort);
        this.security.applySecurityHeaders(res, false);
        let token = "";
        if (method === "GET") {
          token = url.searchParams.get("token") ?? "";
        } else if (method === "POST") {
          const raw = (await readJsonBody(req)) as Record<string, unknown>;
          token = typeof raw?.token === "string" ? raw.token : "";
        } else {
          throw new LocalApiError("Method not allowed", 405);
        }

        if (!this.security.consumeBootstrapToken(token)) {
          throw new LocalApiError("Invalid, expired, or already used bootstrap token", 401);
        }

        res.setHeader("Set-Cookie", this.security.buildSessionCookieHeader());
        if (method === "GET") {
          res.statusCode = 302;
          res.setHeader("Location", "/");
          res.end();
        } else {
          sendJson(res, 200, { authenticated: true });
        }
        return;
      }

      const isApi = url.pathname.startsWith("/api/");
      if (isApi) {
        this.security.applySecurityHeaders(res, false);
        const { authMethod } = this.security.authenticateApiRequest(req, this.boundPort);
        // Resolve server-side principal on every request (immediate revocation/expiry enforcement)
        const principal = this.runtime.actorRegistry.resolveVerifiedPrincipal(this.boundActorId);
        const auth: LocalApiAuthContext = {
          actorId: principal.actorId,
          actorKind: principal.actorKind,
          authMethod,
          principal,
        };
        await handleApiRoute(req, res, url, this.runtime, this.sseBroker, auth);
        return;
      }

      // Non-API UI routes: strictly enforce loopback Host header and NEVER issue credentials on GET /
      this.security.assertLoopbackHost(req, this.boundPort);
      if (method !== "GET" && method !== "HEAD") {
        throw new LocalApiError("Method not allowed", 405);
      }

      const isRootHtml = url.pathname === "/" || url.pathname === "/index.html";
      if (isRootHtml && !this.security.hasValidSessionCookie(req)) {
        this.security.applySecurityHeaders(res, true);
        res.statusCode = 401;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(UNAUTHENTICATED_LOCK_HTML);
        return;
      }

      const asset = this.resolveUiAsset?.(url.pathname, isRootHtml ? this.security.csrfToken : "");
      if (!asset) {
        this.security.applySecurityHeaders(res, false);
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Not Found");
        return;
      }

      this.security.applySecurityHeaders(res, Boolean(asset.isHtml));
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
    this.boundPort = 0;
    srv.closeIdleConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
}
