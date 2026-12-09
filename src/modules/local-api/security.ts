import crypto from "node:crypto";
import type http from "node:http";
import { LocalApiError, PolicyDeniedError, SynapseError } from "../../kernel/errors.js";
import type { ActorKind, ActorPrincipal } from "../../kernel/stage6-types.js";
import type { OperationCategory } from "../../kernel/types.js";
import type { SynapseRuntime } from "../../runtime/runtime.js";
import { redactText } from "../security/index.js";

export const MAX_JSON_BODY_BYTES = 256 * 1024;
const SESSION_COOKIE_NAME = "synapse_session";
const DEFAULT_BOOTSTRAP_TTL_MS = 5 * 60_000;

export interface LocalApiAuthContext {
  actorId: string;
  actorKind: ActorKind;
  authMethod: "bearer" | "cookie";
  principal: ActorPrincipal;
}

export interface ApiMutationPolicySpec {
  operation: string;
  category: OperationCategory;
  input: Record<string, unknown>;
  requiresHumanHighRisk?: boolean;
}

export function authorizeApiMutation(
  runtime: SynapseRuntime,
  auth: LocalApiAuthContext,
  spec: ApiMutationPolicySpec,
): void {
  if (spec.requiresHumanHighRisk) {
    const hasHumanAuthority =
      auth.principal.actorKind === "HUMAN" &&
      auth.principal.scopes.includes("approve:high_risk") &&
      auth.principal.capabilities.includes("approval.decide.high_risk");
    if (!hasHumanAuthority) {
      runtime.auditService.record({
        taskId: `api-${crypto.randomUUID().slice(0, 12)}`,
        actor: auth.actorId,
        operation: spec.operation,
        category: spec.category,
        workingDirectory: runtime.config.workspaceDir,
        input: spec.input,
        policyLevel: "HUMAN_APPROVAL",
        policyDecision: "DENIED",
        approvalStatus: "denied",
        status: "DENIED",
        exitCode: 1,
        durationMs: 0,
        errorSummary: `HUMAN principal with approve:high_risk required for '${spec.operation}'`,
      });
      throw new PolicyDeniedError(
        `Operation '${spec.operation}' requires a server-verified HUMAN principal with 'approve:high_risk' authority`,
        {
          details: { operation: spec.operation, actorId: auth.actorId, actorKind: auth.actorKind },
        },
      );
    }
  }
}

export function recordApiMutationAudit(
  runtime: SynapseRuntime,
  auth: LocalApiAuthContext,
  spec: ApiMutationPolicySpec,
  status: "SUCCEEDED" | "FAILED" | "DENIED" = "SUCCEEDED",
  errorSummary?: string | null,
): void {
  runtime.auditService.record({
    taskId: `api-${crypto.randomUUID().slice(0, 12)}`,
    actor: auth.actorId,
    operation: spec.operation,
    category: spec.category,
    workingDirectory: runtime.config.workspaceDir,
    input: spec.input,
    policyLevel: spec.requiresHumanHighRisk ? "HUMAN_APPROVAL" : "AUTO",
    policyDecision:
      status === "DENIED" ? "DENIED" : spec.requiresHumanHighRisk ? "HUMAN_APPROVAL" : "AUTO",
    approvalStatus:
      status === "DENIED" ? "denied" : spec.requiresHumanHighRisk ? "approved" : "not_required",
    status: status === "SUCCEEDED" ? "COMPLETED" : status,
    exitCode: status === "SUCCEEDED" ? 0 : 1,
    durationMs: 0,
    errorSummary: errorSummary ?? null,
  });
}

export class LocalApiSecurity {
  public readonly sessionToken: string;
  public readonly csrfToken: string;
  private readonly bootstrapTokens = new Map<string, { expiresAt: number; consumed: boolean }>();

  constructor(options?: { sessionToken?: string; csrfToken?: string }) {
    this.sessionToken = options?.sessionToken ?? crypto.randomBytes(32).toString("hex");
    this.csrfToken = options?.csrfToken ?? crypto.randomBytes(24).toString("hex");
  }

  public issueBootstrapToken(ttlMs = DEFAULT_BOOTSTRAP_TTL_MS): string {
    this.pruneExpiredBootstrapTokens();
    const token = crypto.randomBytes(32).toString("hex");
    this.bootstrapTokens.set(token, {
      expiresAt: Date.now() + Math.max(1_000, ttlMs),
      consumed: false,
    });
    return token;
  }

  public consumeBootstrapToken(rawToken: string): boolean {
    const candidate = rawToken.trim();
    if (!candidate) {
      return false;
    }
    const now = Date.now();
    this.pruneExpiredBootstrapTokens(now);
    let matchedKey: string | null = null;
    for (const [stored, state] of this.bootstrapTokens.entries()) {
      if (this.safeEqual(candidate, stored) && !state.consumed && state.expiresAt > now) {
        matchedKey = stored;
      }
    }
    if (!matchedKey) {
      return false;
    }
    const entry = this.bootstrapTokens.get(matchedKey);
    if (!entry || entry.consumed || entry.expiresAt <= now) {
      return false;
    }
    entry.consumed = true;
    this.bootstrapTokens.delete(matchedKey);
    return true;
  }

  private pruneExpiredBootstrapTokens(now = Date.now()): void {
    for (const [key, state] of this.bootstrapTokens.entries()) {
      if (state.consumed || state.expiresAt <= now) {
        this.bootstrapTokens.delete(key);
      }
    }
  }

  public hasValidSessionCookie(req: http.IncomingMessage): boolean {
    const cookies = this.parseCookies(req.headers.cookie);
    const cookieVal = cookies.get(SESSION_COOKIE_NAME);
    return Boolean(cookieVal && this.safeEqual(cookieVal, this.sessionToken));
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

  public authenticateApiRequest(
    req: http.IncomingMessage,
    port: number,
  ): { authMethod: "bearer" | "cookie" } {
    this.assertLoopbackHost(req, port);
    this.assertAllowedOrigin(req, port);

    const method = (req.method ?? "GET").toUpperCase();
    const isMutating = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

    // Option 1: Authorization: Bearer <sessionToken> (programmatic clients / CLI)
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      if (this.safeEqual(token, this.sessionToken)) {
        return { authMethod: "bearer" };
      }
      throw new LocalApiError("Invalid session bearer token", 401);
    }

    // Option 2: Same-origin browser session cookie (+ mandatory X-Synapse-CSRF on mutating requests)
    if (!this.hasValidSessionCookie(req)) {
      throw new LocalApiError("Authentication required for local SYNAPSE API", 401);
    }

    if (isMutating) {
      const csrfHeader = req.headers["x-synapse-csrf"];
      if (typeof csrfHeader !== "string" || !this.safeEqual(csrfHeader, this.csrfToken)) {
        throw new LocalApiError("Missing or invalid X-Synapse-CSRF header", 403);
      }
    }
    return { authMethod: "cookie" };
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
      IDENTITY_ERROR: 403,
      PROJECT_ERROR: 400,
      WORK_ERROR: 400,
      HANDOFF_ERROR: 400,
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
    const isConflict = error.details?.conflict === true;
    const isNotFound =
      (error.code === "HANDOFF_ERROR" ||
        error.code === "WORK_ERROR" ||
        error.code === "PROJECT_ERROR") &&
      /not found/i.test(error.message);
    const httpStatus = isConflict ? 409 : isNotFound ? 404 : (statusMap[error.code] ?? 500);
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
