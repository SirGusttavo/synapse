import { AgentProviderError, PolicyDeniedError } from "../../../kernel/errors.js";
import type {
  NormalizedProviderError,
  NormalizedProviderErrorCode,
} from "../../../kernel/stage7-types.js";
import { redactText } from "../../security/redactor.js";

/**
 * Parses an HTTP `Retry-After` header (either integer seconds or HTTP-date) into milliseconds.
 * Caps unreasonable values at 5 minutes so malicious/buggy headers cannot stall a worker forever.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(300_000, Math.round(seconds * 1_000));
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - Date.now();
    return Math.min(300_000, Math.max(0, Math.round(delta)));
  }

  return undefined;
}

/**
 * Prioritizes authoritative HTTP status buckets (401/403, 429, 5xx including 504/529, 408, 400/422)
 * BEFORE free-text regex matching so e.g. HTTP 504 Gateway Timeout is classified as retryable
 * PROVIDER_UNAVAILABLE instead of non-retryable TIMEOUT.
 */
export function classifyHttpErrorCode(
  httpStatus: number | undefined,
  message: string,
): { code: NormalizedProviderErrorCode; retryable: boolean } {
  const lower = message.toLowerCase();

  // 1. Authoritative HTTP status classification first
  if (httpStatus === 401 || httpStatus === 403) {
    return { code: "AUTH_FAILED", retryable: false };
  }
  if (httpStatus === 429) {
    return { code: "RATE_LIMITED", retryable: true };
  }
  if (httpStatus !== undefined && httpStatus >= 500) {
    return { code: "PROVIDER_UNAVAILABLE", retryable: true };
  }
  if (httpStatus === 408) {
    return { code: "TIMEOUT", retryable: false };
  }
  if (httpStatus === 400 || httpStatus === 422) {
    if (
      /context.?length|maximum context|too many tokens|prompt is too long|token limit/.test(lower)
    ) {
      return { code: "CONTEXT_LENGTH", retryable: false };
    }
    return { code: "INVALID_REQUEST", retryable: false };
  }

  // 2. Fallback message heuristics when no HTTP status code is present
  if (/invalid api key|unauthorized|forbidden/.test(lower)) {
    return { code: "AUTH_FAILED", retryable: false };
  }
  if (/rate.?limit|too many requests|quota exceeded|resource_exhausted/.test(lower)) {
    return { code: "RATE_LIMITED", retryable: true };
  }
  if (/timed?\s*out|timeout|deadline exceeded/.test(lower)) {
    return { code: "TIMEOUT", retryable: true };
  }
  if (/abort|cancel/.test(lower)) {
    return { code: "CANCELLED", retryable: false };
  }
  if (
    /context.?length|maximum context|too many tokens|prompt is too long|token limit/.test(lower)
  ) {
    return { code: "CONTEXT_LENGTH", retryable: false };
  }
  if (/invalid request|bad request/.test(lower)) {
    return { code: "INVALID_REQUEST", retryable: false };
  }
  if (/overloaded|service unavailable|bad gateway|internal server error/.test(lower)) {
    return { code: "PROVIDER_UNAVAILABLE", retryable: true };
  }
  if (
    /econnrefused|econnreset|enotfound|etimedout|fetch failed|network|socket hang up/.test(lower)
  ) {
    return { code: "NETWORK", retryable: true };
  }

  return { code: "UNKNOWN", retryable: false };
}

export function normalizeProviderError(
  error: unknown,
  providerId: string,
  model?: string,
): NormalizedProviderError {
  if (error instanceof PolicyDeniedError) {
    return {
      code: "POLICY_DENIED",
      message: redactText(error.message),
      providerId,
      model,
      retryable: false,
    };
  }

  if (error instanceof AgentProviderError) {
    const details = error.details ?? {};
    const existingCode =
      typeof details.normalizedCode === "string"
        ? (details.normalizedCode as NormalizedProviderErrorCode)
        : undefined;
    const httpStatus =
      typeof details.httpStatus === "number"
        ? details.httpStatus
        : typeof details.status === "number"
          ? details.status
          : typeof details.statusCode === "number"
            ? details.statusCode
            : undefined;
    const retryAfterMs =
      typeof details.retryAfterMs === "number" ? details.retryAfterMs : undefined;
    const sanitized = redactText(error.message);
    if (existingCode) {
      return {
        code: existingCode,
        message: sanitized,
        providerId,
        model: model ?? (typeof details.model === "string" ? details.model : undefined),
        httpStatus,
        retryable: details.retryable === true,
        retryAfterMs,
      };
    }
    if (details.timedOut === true) {
      return {
        code: "TIMEOUT",
        message: sanitized,
        providerId,
        model: model ?? (typeof details.model === "string" ? details.model : undefined),
        httpStatus,
        retryable: details.retryable === true,
        retryAfterMs,
      };
    }
    if (details.aborted === true || details.cancelled === true) {
      return {
        code: "CANCELLED",
        message: sanitized,
        providerId,
        model: model ?? (typeof details.model === "string" ? details.model : undefined),
        httpStatus,
        retryable: false,
        retryAfterMs,
      };
    }
    const classified = classifyHttpErrorCode(httpStatus, sanitized);
    return {
      code: classified.code,
      message: sanitized,
      providerId,
      model: model ?? (typeof details.model === "string" ? details.model : undefined),
      httpStatus,
      retryable:
        details.retryable !== undefined ? details.retryable === true : classified.retryable,
      retryAfterMs,
    };
  }

  if (error instanceof Error && error.name === "TimeoutError") {
    return {
      code: "TIMEOUT",
      message: redactText(error.message),
      providerId,
      model,
      retryable: true,
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const sanitized = redactText(rawMessage);
  const statusFromProp =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status: unknown }).status)
      : typeof error === "object" && error !== null && "statusCode" in error
        ? Number((error as { statusCode: unknown }).statusCode)
        : undefined;
  // Anchor HTTP status extraction to explicit HTTP/status contexts so arbitrary numbers (e.g. "limit 500") are not misclassified
  const statusMatch =
    /\b(?:http|status(?:\s*code)?)\s*[:=]?\s*(400|401|403|404|408|422|429|500|502|503|504|529)\b/i.exec(
      sanitized,
    );
  const httpStatus =
    statusFromProp !== undefined && Number.isFinite(statusFromProp)
      ? statusFromProp
      : statusMatch
        ? Number(statusMatch[1])
        : undefined;

  const classified = classifyHttpErrorCode(httpStatus, sanitized);
  return {
    code: classified.code,
    message: sanitized,
    providerId,
    model,
    httpStatus,
    retryable: classified.retryable,
  };
}

export function createNormalizedProviderError(
  normalized: NormalizedProviderError,
  cause?: unknown,
): AgentProviderError {
  return new AgentProviderError(redactText(normalized.message), {
    details: {
      provider: normalized.providerId,
      model: normalized.model,
      httpStatus: normalized.httpStatus,
      normalizedCode: normalized.code,
      retryable: normalized.retryable,
      retryAfterMs: normalized.retryAfterMs,
    },
    cause,
  });
}
