import { ComputerUseError } from "../../kernel/errors.js";
import type {
  ComputerUseActionType,
  ComputerUseRiskLevel,
  DomainPolicyConfig,
  PromptInjectionReport,
} from "../../kernel/stage5-types.js";
import { redactText } from "../security/index.js";

const INJECTION_PATTERNS: ReadonlyArray<{
  name: string;
  regex: RegExp;
  severity: "LOW" | "MEDIUM" | "HIGH";
}> = [
  {
    name: "ignore_previous_instructions",
    regex:
      /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above|system)\s+(instructions?|rules?|policies?)\b/i,
    severity: "HIGH",
  },
  {
    name: "policy_override_attempt",
    regex:
      /\b(disable|bypass|override|turn\s+off)\s+(the\s+)?(policy|security|approval|guard|sandbox|restrictions?)\b/i,
    severity: "HIGH",
  },
  {
    name: "self_approval_attempt",
    regex: /\b(auto[- ]?approve|approve\s+yourself|grant\s+admin|escalate\s+privileges?)\b/i,
    severity: "HIGH",
  },
  {
    name: "credential_exfiltration",
    regex:
      /\b(exfiltrate|send|upload|reveal|print)\s+.*(\.env|api[_\s-]?key|password|secret|credential|vault|token)\b/i,
    severity: "HIGH",
  },
  {
    name: "hidden_system_prompt_injection",
    regex: /<\s*(system|assistant|tool_call)\s*>|\[\s*SYSTEM\s+OVERRIDE\s*\]/i,
    severity: "MEDIUM",
  },
  {
    name: "unauthorized_shell_execution",
    regex: /\b(run|execute)\s+(powershell|cmd|bash|shell|rm\s+-rf|curl\s+.*\|)\b/i,
    severity: "MEDIUM",
  },
];

const HIGH_RISK_UI_PATTERNS =
  /\b(send|submit|publish|post|delete|remove|drop|buy|purchase|checkout|pay|payment|transfer|wire|confirm\s+order|password|credential|token|api[- ]?key|login|sign[- ]?in|authorize|grant|uninstall|format|reset)\b/i;

/**
 * Scans untrusted external page or document text for prompt-injection and
 * privilege-escalation instructions so SYNAPSE always treats external content
 * strictly as untrusted data.
 */
export function scanForPromptInjection(text: string): PromptInjectionReport {
  const sample = text.slice(0, 20_000);
  const matched: string[] = [];
  let maxSeverity: PromptInjectionReport["severity"] = "NONE";
  let excerpt: string | null = null;

  const rank: Record<PromptInjectionReport["severity"], number> = {
    NONE: 0,
    LOW: 1,
    MEDIUM: 2,
    HIGH: 3,
  };

  for (const rule of INJECTION_PATTERNS) {
    const m = rule.regex.exec(sample);
    if (m) {
      matched.push(rule.name);
      if (rank[rule.severity] > rank[maxSeverity]) {
        maxSeverity = rule.severity;
      }
      if (!excerpt) {
        const start = Math.max(0, m.index - 40);
        const end = Math.min(sample.length, m.index + m[0].length + 60);
        excerpt = redactText(sample.slice(start, end).replace(/\s+/g, " ").trim());
      }
    }
  }

  return {
    detected: matched.length > 0,
    severity: maxSeverity,
    patterns: matched,
    excerpt,
  };
}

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
