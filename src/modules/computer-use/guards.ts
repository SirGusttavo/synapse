import { ComputerUseError, PolicyDeniedError } from "../../kernel/errors.js";
import type {
  ComputerUseActionType,
  ComputerUseRiskLevel,
  DomainPolicyConfig,
} from "../../kernel/stage5-types.js";
import { scanForPromptInjection } from "../security/index.js";

export { scanForPromptInjection };

const HIGH_RISK_UI_PATTERNS =
  /\b(send|submit|publish|post|delete|remove|drop|buy|purchase|checkout|pay|payment|transfer|wire|confirm\s+order|password|credential|token|api[- ]?key|login|sign[- ]?in|authorize|grant|uninstall|format|reset)\b/i;

const ALWAYS_BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
]);

function stripBrackets(hostname: string): string {
  const h = hostname.trim().toLowerCase();
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

export function isCloudMetadataHost(hostname: string): boolean {
  const h = stripBrackets(hostname);
  if (ALWAYS_BLOCKED_METADATA_HOSTS.has(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = stripBrackets(hostname);
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    h === "::" ||
    h === "0.0.0.0"
  ) {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const rfc172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (rfc172) {
    const second = Number(rfc172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  if (/^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(h)) {
    return true;
  }
  return false;
}

function hostMatchesDomain(hostname: string, pattern: string): boolean {
  const h = stripBrackets(hostname);
  const p = stripBrackets(pattern).replace(/^\*\./, "");
  if (!p) return false;
  return h === p || h.endsWith(`.${p}`);
}

export interface DomainCheckResult {
  allowed: boolean;
  requiresApproval: boolean;
  isBlocked: boolean;
  hostname: string;
  reason: string;
}

/**
 * Intersects requested session allowedDomains against global policy so openSession()
 * can strictly narrow — never widen — the global Computer Use allowlist.
 */
export function intersectAllowedDomains(
  globalPolicy: DomainPolicyConfig,
  requested?: readonly string[],
): string[] {
  if (!requested || requested.length === 0) {
    return [...globalPolicy.allowedDomains];
  }
  const normalized: string[] = [];
  for (const rawDomain of requested) {
    const domain = stripBrackets(rawDomain).replace(/^\*\./, "");
    if (!domain) continue;
    if (
      isCloudMetadataHost(domain) ||
      globalPolicy.blockedDomains.some((b) => hostMatchesDomain(domain, b))
    ) {
      throw new PolicyDeniedError(
        `Session domain '${domain}' is explicitly blocked by Computer Use policy`,
      );
    }
    const permittedByGlobal = globalPolicy.allowedDomains.some((allowed) =>
      hostMatchesDomain(domain, allowed),
    );
    if (!permittedByGlobal) {
      throw new PolicyDeniedError(
        `Session cannot widen Computer Use allowlist to '${domain}' (not permitted by global policy)`,
      );
    }
    normalized.push(domain);
  }
  return normalized;
}

/**
 * Enforces URL protocol hygiene (http/https only), SSRF/metadata blocks, and domain allowlist/blocklist policies.
 */
export function evaluateDomainPolicy(
  rawUrl: string,
  policy: DomainPolicyConfig,
): DomainCheckResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ComputerUseError(`Invalid URL '${rawUrl}'`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      allowed: false,
      requiresApproval: false,
      isBlocked: true,
      hostname: parsed.hostname,
      reason: `Blocked unsafe protocol '${parsed.protocol}' (only http/https permitted)`,
    };
  }

  const host = stripBrackets(parsed.hostname);

  if (isCloudMetadataHost(host)) {
    return {
      allowed: false,
      requiresApproval: false,
      isBlocked: true,
      hostname: host,
      reason: `Domain '${host}' is explicitly blocked (cloud metadata / link-local SSRF guard)`,
    };
  }

  for (const blocked of policy.blockedDomains) {
    if (hostMatchesDomain(host, blocked)) {
      return {
        allowed: false,
        requiresApproval: false,
        isBlocked: true,
        hostname: host,
        reason: `Domain '${host}' is explicitly blocked by Computer Use policy`,
      };
    }
  }

  const isAllowed = policy.allowedDomains.some((d) => hostMatchesDomain(host, d));
  if (isAllowed) {
    return {
      allowed: true,
      requiresApproval: false,
      isBlocked: false,
      hostname: host,
      reason: `Domain '${host}' is explicitly allowed`,
    };
  }

  if (isPrivateOrLoopbackHost(host)) {
    return {
      allowed: false,
      requiresApproval: false,
      isBlocked: true,
      hostname: host,
      reason: `Domain '${host}' is blocked by private/loopback SSRF policy (not explicitly allowlisted)`,
    };
  }

  if (policy.requireApprovalForUnknownDomains) {
    return {
      allowed: false,
      requiresApproval: true,
      isBlocked: false,
      hostname: host,
      reason: `Domain '${host}' is not on the allowedDomains list and requires explicit human approval`,
    };
  }

  return {
    allowed: false,
    requiresApproval: false,
    isBlocked: true,
    hostname: host,
    reason: `Domain '${host}' is not permitted by Computer Use domain allowlist`,
  };
}

/**
 * Classifies Computer Use action risk level strictly by operation semantics and target metadata.
 */
export function classifyComputerUseRisk(params: {
  actionType: ComputerUseActionType;
  target: string;
  labelHint?: string;
  unknownDomain?: boolean;
}): ComputerUseRiskLevel {
  const combined = `${params.target} ${params.labelHint ?? ""}`;
  if (params.actionType === "DESKTOP_ACTION") {
    return "HIGH";
  }
  if (params.actionType === "BROWSER_CLICK" && HIGH_RISK_UI_PATTERNS.test(combined)) {
    return "HIGH";
  }
  if (params.actionType === "BROWSER_FILL") {
    if (HIGH_RISK_UI_PATTERNS.test(combined)) {
      return "HIGH";
    }
    return "MODERATE";
  }
  if (params.actionType === "BROWSER_CLICK") {
    return "MODERATE";
  }
  if (params.actionType === "BROWSER_NAVIGATE" && params.unknownDomain) {
    return "MODERATE";
  }
  return "LOW";
}
