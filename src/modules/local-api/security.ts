import crypto from "node:crypto";
import type http from "node:http";
import { LocalApiError, SynapseError } from "../../kernel/errors.js";
import { redactText } from "../security/index.js";

export const MAX_JSON_BODY_BYTES = 256 * 1024;
const SESSION_COOKIE_NAME = "synapse_session";

export class LocalApiSecurity {
  public readonly sessionToken: string;
  public readonly csrfToken: string;

  constructor(options?: { sessionToken?: string; csrfToken?: string }) {
    this.sessionToken = options?.sessionToken ?? crypto.randomBytes(32).toString("hex");
    this.csrfToken = options?.csrfToken ?? crypto.randomBytes(24).toString("hex");
  }

  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  }

  public applySecurityHeaders(res: http.ServerResponse, isHtml = false): void {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    if (isHtml) {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      );
    }
  }

  public buildSessionCookieHeader(): string {
    return `${SESSION_COOKIE_NAME}=${this.sessionToken}; HttpOnly; SameSite=Strict; Path=/`;
  }

  public assertLoopbackHost(req: http.IncomingMessage, port: number): void {
    const rawHost = (req.headers.host ?? "").trim().toLowerCase();
    const allowedHosts = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      "127.0.0.1",
      "localhost",
    ]);
    if (!allowedHosts.has(rawHost)) {
      throw new LocalApiError("Forbidden Host header (loopback only)", 403);
    }
  }

  public assertAllowedOrigin(req: http.IncomingMessage, port: number): void {
    const origin = req.headers.origin;
    if (!origin) {
      return;
    }
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    if (!allowedOrigins.has(origin.toLowerCase())) {
      throw new LocalApiError("Forbidden cross-origin request", 403);
    }
  }

  private parseCookies(cookieHeader: string | undefined): Map<string, string> {
    const map = new Map<string, string>();
    if (!cookieHeader) {
      return map;
    }
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) {
        map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
    }
    return map;
  }

  public authenticateApiRequest(req: http.IncomingMessage, port: number): void {
    this.assertLoopbackHost(req, port);
    this.assertAllowedOrigin(req, port);

    const method = (req.method ?? "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

    // Option 1: Authorization: Bearer <sessionToken> (programmatic clients / CLI)
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      if (this.safeEqual(token, this.sessionToken)) {
        return;
      }
      throw new LocalApiError("Invalid session bearer token", 401);
    }

    // Option 2: Same-origin browser session cookie (+ mandatory X-Synapse-CSRF on mutating requests)
    const cookies = this.parseCookies(req.headers.cookie);
    const cookieVal = cookies.get(SESSION_COOKIE_NAME);
    if (!cookieVal || !this.safeEqual(cookieVal, this.sessionToken)) {
      throw new LocalApiError("Authentication required for local SYNAPSE API", 401);
    }

    if (isMutating) {
      const csrfHeader = req.headers["x-synapse-csrf"];
      if (typeof csrfHeader !== "string" || !this.safeEqual(csrfHeader, this.csrfToken)) {
        throw new LocalApiError("Missing or invalid X-Synapse-CSRF header", 403);
      }
    }
  }
}

export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new LocalApiError(`Request body exceeds maximum size (${maxBytes} bytes)`, 413);
    }
    chunks.push(buf);
  }

  if (total === 0) {
    return {};
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LocalApiError("Invalid JSON request body", 400);
  }
}

export function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

export function sendError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof LocalApiError) {
    sendJson(res, error.httpStatus, {
      error: {
        code: error.code,
        message: redactText(error.message),
      },
    });
    return;
  }

  if (error instanceof SynapseError) {
    const statusMap: Record<string, number> = {
      VALIDATION_ERROR: 400,
      POLICY_DENIED: 403,
      APPROVAL_DENIED: 403,
      PROJECT_ERROR: 400,
      WORK_ERROR: 400,
      PLANNER_ERROR: 400,
      MEMORY_ERROR: 400,
      VAULT_ERROR: 503,
      COMMAND_ANALYZER_ERROR: 400,
      AGENT_PROVIDER_ERROR: 502,
      AGENT_LIMIT_ERROR: 429,
      DAEMON_ERROR: 409,
      SCHEDULER_ERROR: 400,
      RESEARCH_ERROR: 502,
      KNOWLEDGE_ERROR: 400,
      LEARNING_ERROR: 400,
      RESOURCE_LIMIT_ERROR: 429,
    };
    const httpStatus = statusMap[error.code] ?? 500;
    sendJson(res, httpStatus, {
      error: {
        code: error.code,
        message: redactText(error.message),
      },
    });
    return;
  }

  sendJson(res, 500, {
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected internal error occurred while processing the request.",
    },
  });
}
