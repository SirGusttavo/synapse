import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonc } from "../../config/jsonc.js";
import { PermissionLevelSchema } from "../../config/schema.js";
import { ConfigError } from "../../kernel/errors.js";
import type { OperationCategory, PermissionLevel } from "../../kernel/types.js";
import { isPathWithinWorkspace } from "./workspace-guard.js";

/**
 * Monotonic restriction order: higher numeric severity ALWAYS wins.
 * Policy overlays may tighten restrictions, never relax kernel/base decisions.
 */
export const PERMISSION_SEVERITY: Readonly<Record<PermissionLevel, number>> = {
  AUTO: 0,
  CONDITIONAL: 1,
  HUMAN_APPROVAL: 2,
  DENIED: 3,
};

export function mostRestrictivePermission(a: PermissionLevel, b: PermissionLevel): PermissionLevel {
  return PERMISSION_SEVERITY[a] >= PERMISSION_SEVERITY[b] ? a : b;
}

const OperationCategoryKeySchema = z.enum(["shell", "file", "git", "system"]);

/**
 * Strict schema for `.synapse/policy.jsonc` (and optional global policy files).
 * - Unknown properties are rejected (`.strict()`).
 * - `defaultAction` only accepts `"DENIED"` or `"HUMAN_APPROVAL"` (fail-closed by schema).
 * - Any operation/category entry can only tighten restrictions relative to kernel ceilings.
 */
export const PolicyDocumentSchema = z
  .object({
    version: z.literal(1).default(1),
    mode: z.enum(["strict", "balanced"]).optional(),
    defaultAction: z.enum(["DENIED", "HUMAN_APPROVAL"]).default("DENIED"),
    categories: z.partialRecord(OperationCategoryKeySchema, PermissionLevelSchema).default({}),
    operations: z.record(z.string().min(1), PermissionLevelSchema).default({}),
    deniedOperations: z.array(z.string().min(1)).default([]),
    deniedPaths: z.array(z.string().min(1)).default([]),
    requireHumanApprovalFor: z.array(z.string().min(1)).default([]),
  })
  .strict();

export type PolicyDocument = z.infer<typeof PolicyDocumentSchema>;
export type PolicyDocumentInput = z.input<typeof PolicyDocumentSchema>;

export function parsePolicyDocument(raw: unknown, sourceLabel = "policy"): PolicyDocument {
  const parsed = PolicyDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid SYNAPSE policy (${sourceLabel}): ${summary}`, {
      details: { source: sourceLabel, issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

/**
 * Loads and strictly validates a JSONC policy file from disk.
 * Fails closed by throwing `ConfigError` if the file cannot be read, contains invalid JSONC,
 * or violates `PolicyDocumentSchema`.
 */
export function loadPolicyFile(filePath: string): PolicyDocument {
  const resolved = path.resolve(filePath);
  let rawText: string;
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ConfigError(`Policy file must be a regular file (not a symlink): ${resolved}`, {
        details: { filePath: resolved },
      });
    }
    rawText = fs.readFileSync(resolved, "utf8");
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(`Failed to read policy file: ${resolved}`, {
      details: { filePath: resolved },
      cause: error,
    });
  }

  const parsedJson = parseJsonc(rawText, resolved);
  return parsePolicyDocument(parsedJson, resolved);
}

/**
 * Discovers and validates `<workspaceDir>/.synapse/policy.jsonc` (or `.json` fallback).
 * Returns `null` when no workspace policy file exists; throws `ConfigError` if present and invalid
 * or if the policy file escapes the workspace via symlink.
 */
export function loadWorkspacePolicy(workspaceDir: string): {
  policy: PolicyDocument | null;
  policyFilePath: string | null;
} {
  const resolvedWorkspace = path.resolve(workspaceDir);
  const candidates = [
    path.join(resolvedWorkspace, ".synapse", "policy.jsonc"),
    path.join(resolvedWorkspace, ".synapse", "policy.json"),
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    if (!isPathWithinWorkspace(resolvedWorkspace, candidate)) {
      throw new ConfigError(`Workspace policy file escapes authorized workspace: ${candidate}`, {
        details: { filePath: candidate },
      });
    }
    const policy = loadPolicyFile(candidate);
    return { policy, policyFilePath: candidate };
  }

  return { policy: null, policyFilePath: null };
}

/**
 * Merges an optional global policy and an optional project policy using strict
 * most-restrictive precedence (`DENIED > HUMAN_APPROVAL > CONDITIONAL > AUTO`).
 * Neither layer can relax restrictions declared by the other.
 */
export function mergePolicyDocuments(
  globalPolicy?: PolicyDocument | null,
  projectPolicy?: PolicyDocument | null,
): PolicyDocument | null {
  if (!globalPolicy && !projectPolicy) {
    return null;
  }
  if (globalPolicy && !projectPolicy) {
    return globalPolicy;
  }
  if (!globalPolicy && projectPolicy) {
    return projectPolicy;
  }

  const g = globalPolicy as PolicyDocument;
  const p = projectPolicy as PolicyDocument;

  const categories: Partial<Record<OperationCategory, PermissionLevel>> = {};
  const allCategories = new Set<OperationCategory>([
    ...(Object.keys(g.categories) as OperationCategory[]),
    ...(Object.keys(p.categories) as OperationCategory[]),
  ]);
  for (const cat of allCategories) {
    const gLevel = g.categories[cat];
    const pLevel = p.categories[cat];
    if (gLevel && pLevel) {
      categories[cat] = mostRestrictivePermission(gLevel, pLevel);
    } else if (gLevel) {
      categories[cat] = gLevel;
    } else if (pLevel) {
      categories[cat] = pLevel;
    }
  }

  const operations: Record<string, PermissionLevel> = {};
  const allOps = new Set([...Object.keys(g.operations), ...Object.keys(p.operations)]);
  for (const op of allOps) {
    const gLevel = g.operations[op];
    const pLevel = p.operations[op];
    if (gLevel && pLevel) {
      operations[op] = mostRestrictivePermission(gLevel, pLevel);
    } else if (gLevel) {
      operations[op] = gLevel;
    } else if (pLevel) {
      operations[op] = pLevel;
    }
  }

  const mode =
    g.mode === "strict" || p.mode === "strict" ? "strict" : (p.mode ?? g.mode ?? undefined);

  const defaultAction =
    g.defaultAction === "DENIED" || p.defaultAction === "DENIED" ? "DENIED" : "HUMAN_APPROVAL";

  return {
    version: 1,
    ...(mode !== undefined ? { mode } : {}),
    defaultAction,
    categories,
    operations,
    deniedOperations: [...new Set([...g.deniedOperations, ...p.deniedOperations])],
    deniedPaths: [...new Set([...g.deniedPaths, ...p.deniedPaths])],
    requireHumanApprovalFor: [
      ...new Set([...g.requireHumanApprovalFor, ...p.requireHumanApprovalFor]),
    ],
  };
}

function normalizeRelativePosix(workspaceDir: string, candidatePath: string): string | null {
  const rel = path.relative(path.resolve(workspaceDir), path.resolve(candidatePath));
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  const posix = rel.split(path.sep).join("/");
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function compilePolicyPathPattern(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const escaped = normalized
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__GLOBSTAR__/g, ".*");
  const flags = process.platform === "win32" ? "i" : "";
  return new RegExp(`^${escaped}(?:/.*)?$`, flags);
}

/**
 * Checks whether a candidate path inside the workspace matches any `deniedPaths` rule
 * from the active policy document.
 */
export function findMatchingDeniedPathRule(
  workspaceDir: string,
  baseDir: string,
  rawPath: string,
  deniedPaths: readonly string[],
): string | null {
  if (deniedPaths.length === 0) {
    return null;
  }
  const resolved = path.resolve(baseDir, rawPath);
  const rel = normalizeRelativePosix(workspaceDir, resolved);
  if (rel === null) {
    return null;
  }

  for (const rule of deniedPaths) {
    const regex = compilePolicyPathPattern(rule);
    if (regex.test(rel)) {
      return rule;
    }
  }
  return null;
}
