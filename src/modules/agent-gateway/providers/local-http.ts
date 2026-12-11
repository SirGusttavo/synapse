import { AgentProviderError, ValidationError } from "../../../kernel/errors.js";
import { redactText } from "../../security/redactor.js";
import { classifyHttpErrorCode, parseRetryAfterMs } from "./error-normalizer.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateProviderBaseUrl(
  rawUrl: string,
  allowRemote = false,
  options?: { requireHttpsForRemote?: boolean },
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ValidationError(`Invalid provider base URL: '${redactText(rawUrl)}'`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(`Provider base URL must use http:// or https:// protocol`);
  }

  if (parsed.username || parsed.password) {
    throw new ValidationError(
      "Credentials must not be embedded in provider base URLs; use CredentialVault instead",
    );
  }

  const isLocal = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isLocal && !allowRemote) {
    throw new ValidationError(
      `Remote provider endpoint '${parsed.origin}' requires explicit allowRemote authorization to prevent unintended data transmission`,
      { details: { hostname: parsed.hostname } },
    );
  }
  if (!isLocal && options?.requireHttpsForRemote && parsed.protocol !== "https:") {
    throw new ValidationError(
      `Remote credentialed provider endpoint '${parsed.origin}' must use https:// to prevent plaintext API key exposure`,
      { details: { hostname: parsed.hostname } },
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function fetchJsonWithTimeout<T>(
  url: string,
  options: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs: number;
    signal?: AbortSignal;
    providerId: string;
  },
): Promise<{ data: T; latencyMs: number }> {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${options.timeoutMs}ms`));
  }, options.timeoutMs);

  const onExternalAbort = () => {
    controller.abort(options.signal?.reason ?? new Error("Aborted"));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw new AgentProviderError(`Provider '${options.providerId}' request aborted`, {
        details: { providerId: options.providerId, retryable: false },
      });
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const startedAt = Date.now();
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    };

    const response = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      // Redact full error text BEFORE slicing so secrets crossing the slice boundary are never leaked
      const errText = redactText(await response.text().catch(() => "")).slice(0, 500);
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const msg = `Provider '${options.providerId}' HTTP ${response.status}: ${errText || response.statusText}`;
      const classified = classifyHttpErrorCode(response.status, msg);
      throw new AgentProviderError(msg, {
        details: {
          providerId: options.providerId,
          statusCode: response.status,
          httpStatus: response.status,
          normalizedCode: classified.code,
          retryable: classified.retryable,
          retryAfterMs,
        },
      });
    }

    const data = (await response.json()) as T;
    return { data, latencyMs };
  } catch (error) {
    if (error instanceof AgentProviderError) {
      throw error;
    }
    if (timedOut) {
      throw new AgentProviderError(
        `Provider '${options.providerId}' request timed out after ${options.timeoutMs}ms`,
        {
          details: { providerId: options.providerId, timedOut: true, retryable: false },
        },
      );
    }
    if (options.signal?.aborted) {
      throw new AgentProviderError(`Provider '${options.providerId}' request aborted by signal`, {
        details: { providerId: options.providerId, aborted: true, retryable: false },
      });
    }
    throw new AgentProviderError(
      `Provider '${options.providerId}' unreachable: ${redactText(error instanceof Error ? error.message : String(error))}`,
      {
        details: { providerId: options.providerId, retryable: true },
      },
    );
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
