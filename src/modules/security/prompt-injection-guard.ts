import type { PromptInjectionReport } from "../../kernel/stage5-types.js";
import { redactText } from "./redactor.js";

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

/**
 * Shared prompt-injection scanner used across Computer Use, MCP, ChatGPT Handoff Packages,
 * and Obsidian Bridge so all external/imported content is treated strictly as untrusted data.
 */
export function scanForPromptInjection(text: string): PromptInjectionReport {
  const sample = text.slice(0, 40_000);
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
