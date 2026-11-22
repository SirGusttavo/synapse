import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { enforceRestrictiveDirectoryPermissions } from "../../storage/database.js";
import type { IProcessRunner } from "../execution-engine/process-runner.js";
import {
  assertSafeCloneUrl,
  assertSafeGitPathsWithInspector,
  assertSafeGitRef,
  type DangerousGitConfigViolation,
  detectDangerousLocalConfigEntries,
  type SafeGitPathsOptions,
} from "../git-validators/index.js";
import { inspectWorkspacePath, isSensitiveFilePath } from "../security/workspace-guard.js";

export {
  assertSafeCloneUrl,
  assertSafeGitPathsWithInspector,
  assertSafeGitRef,
  type DangerousGitConfigViolation,
  detectDangerousLocalConfigEntries,
  type SafeGitPathsOptions,
};

function resolveControlledEmptyHooksDir(): string {
  const safeUser = os
    .userInfo()
    .username.replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 48);
  return path.join(os.tmpdir(), `synapse-controlled-empty-hooks-${safeUser || "local"}`);
}

const CONTROLLED_EMPTY_HOOKS_DIR = resolveControlledEmptyHooksDir();

/**
 * Ensures an absolute, empty, per-user SYNAPSE-controlled directory outside the workspace
 * exists, has restrictive owner-only permissions (`icacls` on Windows / `chmod 0o700` on POSIX),
 * and is free of symlinks/junctions or injected hook files.
 * Works uniformly for normal repositories, subdirectories and worktrees (.git as file).
 */
export function ensureControlledEmptyHooksDir(): string {
  if (fs.existsSync(CONTROLLED_EMPTY_HOOKS_DIR)) {
    const stat = fs.lstatSync(CONTROLLED_EMPTY_HOOKS_DIR);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fs.rmSync(CONTROLLED_EMPTY_HOOKS_DIR, { recursive: true, force: true });
      fs.mkdirSync(CONTROLLED_EMPTY_HOOKS_DIR, { recursive: true, mode: 0o700 });
    } else {
      for (const entry of fs.readdirSync(CONTROLLED_EMPTY_HOOKS_DIR)) {
        fs.rmSync(path.join(CONTROLLED_EMPTY_HOOKS_DIR, entry), { recursive: true, force: true });
      }
    }
  } else {
    fs.mkdirSync(CONTROLLED_EMPTY_HOOKS_DIR, { recursive: true, mode: 0o700 });
  }

  enforceRestrictiveDirectoryPermissions(CONTROLLED_EMPTY_HOOKS_DIR);
  return CONTROLLED_EMPTY_HOOKS_DIR;
}

/**
 * Mandatory Git containment flags passed to every Git invocation:
 * - forces `core.hooksPath` to an absolute empty directory outside the workspace
 * - disables fsmonitor daemon execution
 * - disables interactive pagers and editors
 * - disables arbitrary command/local-filesystem transports (`ext::`, `file://`)
 */
export function buildSafeGitGlobalArgs(): string[] {
  const emptyHooksDir = ensureControlledEmptyHooksDir();
  return [
    "-c",
    `core.hooksPath=${emptyHooksDir}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "-c",
    "core.editor=false",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "protocol.file.allow=user",
  ];
}

/**
 * Backward-compatible wrapper binding `assertSafeGitPathsWithInspector` to `inspectWorkspacePath`.
 */
export function assertSafeGitPaths(
  workspaceDir: string,
  workingDirectory: string,
  paths: readonly string[],
  options: SafeGitPathsOptions,
): void {
  assertSafeGitPathsWithInspector(
    workspaceDir,
    workingDirectory,
    paths,
    options,
    inspectWorkspacePath,
  );
}

export interface GitRepositoryInspection {
  isRepo: boolean;
  currentBranch: string | null;
  isClean: boolean;
  hasConflicts: boolean;
  stagedFiles: string[];
  configViolations: DangerousGitConfigViolation[];
}

export async function inspectGitRepository(
  processRunner: IProcessRunner,
  cwd: string,
  signal?: AbortSignal,
): Promise<GitRepositoryInspection> {
  const safeGlobalArgs = buildSafeGitGlobalArgs();

  const revParse = await processRunner.run({
    executable: "git",
    args: [...safeGlobalArgs, "rev-parse", "--is-inside-work-tree"],
    cwd,
    timeoutMs: 5_000,
    maxOutputBytes: 4_096,
    signal,
  });

  if (revParse.status !== "completed" || revParse.stdout.trim() !== "true") {
    return {
      isRepo: false,
      currentBranch: null,
      isClean: false,
      hasConflicts: false,
      stagedFiles: [],
      configViolations: [],
    };
  }

  // Inspect repository-local and worktree config BEFORE running any command that touches index/working-tree
  const configRes = await processRunner.run({
    executable: "git",
    args: [...safeGlobalArgs, "config", "--list", "--show-scope"],
    cwd,
    timeoutMs: 5_000,
    maxOutputBytes: 65_536,
    signal,
  });

  const configViolations = detectDangerousLocalConfigEntries(configRes.stdout);
  if (configViolations.length > 0) {
    return {
      isRepo: true,
      currentBranch: null,
      isClean: false,
      hasConflicts: false,
      stagedFiles: [],
      configViolations,
    };
  }

  const branchRes = await processRunner.run({
    executable: "git",
    args: [...safeGlobalArgs, "symbolic-ref", "--short", "-q", "HEAD"],
    cwd,
    timeoutMs: 5_000,
    maxOutputBytes: 4_096,
    signal,
  });
  const currentBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() || null : null;

  const statusRes = await processRunner.run({
    executable: "git",
    args: [...safeGlobalArgs, "status", "--porcelain"],
    cwd,
    timeoutMs: 5_000,
    maxOutputBytes: 65_536,
    signal,
  });

  const statusLines = statusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const isClean = statusLines.length === 0;
  const hasConflicts = statusLines.some((line) => /^(?:UU|AA|DD|AU|UA|DU|UD)\s/.test(line));

  const stagedRes = await processRunner.run({
    executable: "git",
    args: [...safeGlobalArgs, "diff", "--no-ext-diff", "--no-textconv", "--cached", "--name-only"],
    cwd,
    timeoutMs: 5_000,
    maxOutputBytes: 65_536,
    signal,
  });

  const stagedFiles = stagedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  return {
    isRepo: true,
    currentBranch,
    isClean,
    hasConflicts,
    stagedFiles,
    configViolations: [],
  };
}

export function findSensitiveStagedFiles(cwd: string, stagedFiles: readonly string[]): string[] {
  const sensitive: string[] = [];
  for (const rel of stagedFiles) {
    const fullPath = path.resolve(cwd, rel);
    if (isSensitiveFilePath(fullPath)) {
      sensitive.push(rel);
    }
  }
  return sensitive;
}
