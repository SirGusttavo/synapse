import type { WorkspacePathInspector } from "../../kernel/contracts.js";
import { PolicyDeniedError } from "../../kernel/errors.js";

/**
 * Local/worktree `.git/config` keys that can trigger arbitrary command execution,
 * credential exfiltration or transport hijacking when supplied by an untrusted repository.
 * Note: system and global scopes (e.g. Git Credential Manager, global Git LFS) remain allowed.
 */
const DANGEROUS_LOCAL_CONFIG_KEY_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /^filter\..+\.(?:clean|smudge|process)$/i,
    reason: "Repository-local filter driver (clean/smudge/process) can execute arbitrary commands",
  },
  {
    pattern: /^diff\.external$|^diff\..+\.(?:command|textconv)$/i,
    reason: "Repository-local external diff or textconv driver can execute arbitrary commands",
  },
  {
    pattern: /^merge\..+\.driver$/i,
    reason: "Repository-local custom merge driver can execute arbitrary commands",
  },
  {
    pattern: /^core\.(?:sshcommand|gitproxy|askpass|fsmonitor|hookspath|pager|editor)$/i,
    reason: "Repository-local core execution override is forbidden",
  },
  {
    pattern: /^credential(?:\..+)?\.helper$/i,
    reason: "Repository-local credential.helper override is forbidden (use system/global auth)",
  },
  {
    pattern: /^url\..+\.(?:insteadof|pushinsteadof)$/i,
    reason: "Repository-local URL rewrite (insteadOf / pushInsteadOf) is forbidden",
  },
  {
    pattern: /^remote\..+\.(?:uploadpack|receivepack|proxy|vcs)$/i,
    reason: "Repository-local remote transport command override is forbidden",
  },
  {
    pattern: /^alias\..+$/i,
    reason: "Repository-local Git aliases are forbidden",
  },
  {
    pattern: /^include\.path$|^includeif\..+\.path$/i,
    reason: "Repository-local config include directives are forbidden",
  },
  {
    pattern: /^protocol(?:\..+)?\.allow$/i,
    reason: "Repository-local protocol.allow override is forbidden",
  },
  {
    pattern: /^init\.templatedir$/i,
    reason: "Repository-local init.templateDir override is forbidden",
  },
  {
    pattern: /^gpg(?:\..+)?\.program$/i,
    reason: "Repository-local gpg.program override is forbidden",
  },
];

export interface DangerousGitConfigViolation {
  scope: "local" | "worktree";
  key: string;
  reason: string;
}

export function detectDangerousLocalConfigEntries(
  scopedConfigOutput: string,
): DangerousGitConfigViolation[] {
  const violations: DangerousGitConfigViolation[] = [];
  const lines = scopedConfigOutput.split(/\r?\n/);

  for (const rawLine of lines) {
    if (rawLine.trim().length === 0) {
      continue;
    }
    const tabIdx = rawLine.indexOf("\t");
    if (tabIdx <= 0) {
      continue;
    }
    const scope = rawLine.slice(0, tabIdx).trim().toLowerCase();
    if (scope !== "local" && scope !== "worktree") {
      continue;
    }

    const rest = rawLine.slice(tabIdx + 1);
    const eqIdx = rest.indexOf("=");
    const key = (eqIdx >= 0 ? rest.slice(0, eqIdx) : rest).trim().toLowerCase();

    for (const rule of DANGEROUS_LOCAL_CONFIG_KEY_PATTERNS) {
      if (rule.pattern.test(key)) {
        violations.push({
          scope,
          key,
          reason: rule.reason,
        });
        break;
      }
    }
  }

  return violations;
}

const INVALID_REF_CHARS = /[\0-\x20~^:?*[\\]|(?:\.\.)|(?:\.lock$)|(?:@\{)|(?:\/\/)/;

export function assertSafeGitRef(value: string, fieldLabel: string): void {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) {
    throw new PolicyDeniedError(
      `Invalid Git ${fieldLabel}: cannot be empty or padded with spaces`,
      {
        details: { field: fieldLabel, value },
      },
    );
  }
  if (trimmed.startsWith("-")) {
    throw new PolicyDeniedError(
      `Option injection blocked in Git ${fieldLabel}: cannot start with '-'`,
      { details: { field: fieldLabel, value } },
    );
  }
  if (trimmed.startsWith("+")) {
    throw new PolicyDeniedError(
      `Force refspec blocked in Git ${fieldLabel}: cannot start with '+'`,
      { details: { field: fieldLabel, value } },
    );
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".")) {
    throw new PolicyDeniedError(`Invalid Git ${fieldLabel} format: ${value}`, {
      details: { field: fieldLabel, value },
    });
  }
  if (INVALID_REF_CHARS.test(trimmed)) {
    throw new PolicyDeniedError(`Invalid characters in Git ${fieldLabel}: ${value}`, {
      details: { field: fieldLabel, value },
    });
  }
}

export function assertSafeCloneUrl(url: string): void {
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.startsWith("-")) {
    throw new PolicyDeniedError("Invalid or unsafe Git clone URL", {
      details: { url },
    });
  }
  if (/^ext::/i.test(trimmed) || /^file:\/\//i.test(trimmed)) {
    throw new PolicyDeniedError("Blocked unsafe Git protocol in clone URL", {
      details: { url },
    });
  }
  const isHttps = /^https:\/\/[^\s/$.?#].[^\s]*$/i.test(trimmed);
  const isSshUrl = /^ssh:\/\/[^\s]+$/i.test(trimmed);
  const isScpLike = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/.test(trimmed);

  if (!isHttps && !isSshUrl && !isScpLike) {
    throw new PolicyDeniedError(
      "Git clone URL must use https:// or ssh:// (or git@host:repo syntax)",
      { details: { url } },
    );
  }
}

export interface SafeGitPathsOptions {
  allowOutsideWorkspace: boolean;
  forbidSensitive: boolean;
}

/**
 * Pure validator for Git path arguments that injects a `WorkspacePathInspector`
 * callback from `src/kernel/contracts.ts`, preventing any dependency between
 * `git-validators` and `security` or `git-manager`.
 */
export function assertSafeGitPathsWithInspector(
  workspaceDir: string,
  workingDirectory: string,
  paths: readonly string[],
  options: SafeGitPathsOptions,
  inspectPath: WorkspacePathInspector,
): void {
  for (const rawPath of paths) {
    if (rawPath.startsWith("-")) {
      throw new PolicyDeniedError(
        `Git path cannot start with '-' (use './${rawPath}' if referencing a file): ${rawPath}`,
        { details: { path: rawPath } },
      );
    }

    const info = inspectPath(workspaceDir, workingDirectory, rawPath);
    if (!info.insideWorkspace && !options.allowOutsideWorkspace) {
      throw new PolicyDeniedError(`Git path escapes authorized workspace: ${rawPath}`, {
        details: { path: rawPath },
      });
    }
    if (options.forbidSensitive && info.isSensitive) {
      throw new PolicyDeniedError(
        `Staging or operating on sensitive credential file is blocked: ${rawPath}`,
        { details: { path: rawPath } },
      );
    }
    if (info.isInternalGit) {
      throw new PolicyDeniedError(`Git path cannot target internal .git directory: ${rawPath}`, {
        details: { path: rawPath },
      });
    }
  }
}
