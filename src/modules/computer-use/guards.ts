import { ComputerUseError } from "../../kernel/errors.js";
import type {
  ComputerUseActionType,
  ComputerUseRiskLevel,
  DomainPolicyConfig,
} from "../../kernel/stage5-types.js";
import { scanForPromptInjection } from "../security/index.js";

export { scanForPromptInjection };

const HIGH_RISK_UI_PATTERNS =
  /\b(send|submit|publish|post|delete|remove|drop|buy|purchase|checkout|pay|payment|transfer|wire|confirm\s+order|password|credential|token|api[- ]?key|login|sign[- ]?in|authorize|grant|uninstall|format|reset)\b/i;

function hostMatchesDomain(hostname: string, pattern: string): boolean {
  const h = hostname.toLowerCase().trim();
  const p = pattern.toLowerCase().trim().replace(/^\*\./, "");
  if (!p) return false;
  return h === p || h.endsWith(`.${p}`);
}

export interface DomainCheckResult {
  allowed: boolean;
  requiresApproval: boolean;
  hostname: string;
  reason: string;
}

/**
 * Enforces URL protocol hygiene (http/https only) and domain allowlist/blocklist policies.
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
      hostname: parsed.hostname,
      reason: `Blocked unsafe protocol '${parsed.protocol}' (only http/https permitted)`,
    };
  }

  const host = parsed.hostname.toLowerCase();

  for (const blocked of policy.blockedDomains) {
    if (hostMatchesDomain(host, blocked)) {
      return {
        allowed: false,
        requiresApproval: false,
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
      hostname: host,
      reason: `Domain '${host}' is explicitly allowed`,
    };
  }

  if (policy.requireApprovalForUnknownDomains) {
    return {
      allowed: false,
      requiresApproval: true,
      hostname: host,
      reason: `Domain '${host}' is not on the allowedDomains list and requires explicit human approval`,
    };
  }

  return {
    allowed: false,
    requiresApproval: false,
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
