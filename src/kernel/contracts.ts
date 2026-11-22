/**
 * Pure cross-module architectural contracts hosted in `src/kernel/`.
 *
 * Modules MUST depend on these pure interfaces rather than importing concrete
 * sibling modules directly when only contract types are required.
 */

export interface ResolvedWorkspacePath {
  canonicalPath: string;
  insideWorkspace: boolean;
  isSensitive: boolean;
  isInternalGit: boolean;
  isSensitiveConfig: boolean;
  isWorkspaceRoot: boolean;
  hasReparsePoint: boolean;
  isHardlinked: boolean;
}

export type WorkspacePathInspector = (
  workspaceDir: string,
  baseDir: string,
  targetPath: string,
) => ResolvedWorkspacePath;
