import type { SynapseConfig } from "../../config/schema.js";
import { PolicyDeniedError } from "../../kernel/errors.js";
import type { OperationRequest, PermissionLevel } from "../../kernel/types.js";
import {
  assertSafeCloneUrl,
  assertSafeGitPathsWithInspector,
  assertSafeGitRef,
} from "../git-validators/index.js";
import { analyzeShellCommand } from "./command-analyzer.js";
import { inspectWorkspacePath } from "./workspace-guard.js";

export interface OperationClassification {
  level: PermissionLevel;
  reasons: string[];
  detectedRisks: string[];
  /**
   * Optional candidate workspace paths referenced by the operation, used by
   * `PolicyEngine` to enforce `.synapse/policy.jsonc` `deniedPaths` overlays.
   */
  targetPaths?: string[];
}

export interface OperationPolicyContext {
  workspaceDir: string;
  canonicalWorkingDirectory: string;
  insideWorkspace: boolean;
  securityConfig: SynapseConfig["security"];
}

export interface OperationPolicyClassifier {
  readonly id: string;
  supports(request: Readonly<OperationRequest>): boolean;
  classify(
    request: Readonly<OperationRequest>,
    context: OperationPolicyContext,
  ): OperationClassification;
  isMutating?(request: Readonly<OperationRequest>): boolean;
}

/**
 * Extensible registry of operation policy classifiers.
 *
 * New product modules (e.g., WorkEngine, MemoryStore, ProjectRegistry) can register
 * dedicated classifiers without modifying `PolicyEngine`. Any operation not claimed
 * by a registered classifier fails closed as `DENIED`.
 */
export class OperationPolicyRegistry {
  private readonly classifiers: OperationPolicyClassifier[] = [];
  private readonly classifierIds = new Set<string>();

  public register(classifier: OperationPolicyClassifier): void {
    if (this.classifierIds.has(classifier.id)) {
      throw new PolicyDeniedError(
        `Operation policy classifier '${classifier.id}' is already registered`,
        { details: { classifierId: classifier.id } },
      );
    }
    this.classifierIds.add(classifier.id);
    this.classifiers.push(classifier);
  }

  public resolve(request: Readonly<OperationRequest>): OperationPolicyClassifier | undefined {
    for (const classifier of this.classifiers) {
      if (classifier.supports(request)) {
        return classifier;
      }
    }
    return undefined;
  }

  public listIds(): string[] {
    return this.classifiers.map((c) => c.id);
  }

  public classify(
    request: Readonly<OperationRequest>,
    context: OperationPolicyContext,
  ): OperationClassification {
    const classifier = this.resolve(request);
    if (!classifier) {
      // RNF-01: Strict deny-by-default for unmapped/unknown operations
      return {
        level: "DENIED",
        reasons: [`Unmapped operation '${request.toolName}' is denied by default policy`],
        detectedRisks: ["unmapped_operation"],
      };
    }
    return classifier.classify(request, context);
  }

  public isMutating(request: Readonly<OperationRequest>): boolean {
    const classifier = this.resolve(request);
    if (classifier?.isMutating) {
      return classifier.isMutating(request);
    }
    // Conservative default: unclassified/custom operations require exclusive workspace lock
    return true;
  }
}

export function createShellOperationClassifier(): OperationPolicyClassifier {
  return {
    id: "builtin:shell",
    supports(request) {
      return request.category === "shell" && request.toolName === "shell.exec";
    },
    isMutating() {
      return true;
    },
    classify(request, context) {
      const rawCommand = typeof request.input.command === "string" ? request.input.command : "";
      const analysis = analyzeShellCommand(rawCommand, context.securityConfig.allowedShellCommands);
      return {
        level: analysis.level,
        reasons: analysis.reasons,
        detectedRisks: analysis.detectedRisks,
      };
    },
  };
}

export function createFileOperationClassifier(): OperationPolicyClassifier {
  const isFileMutating = (request: Readonly<OperationRequest>): boolean =>
    request.toolName !== "file.list" &&
    request.toolName !== "file.read" &&
    request.toolName !== "file.search";

  return {
    id: "builtin:file",
    supports(request) {
      return request.category === "file";
    },
    isMutating: isFileMutating,
    classify(request, context) {
      const mutating = isFileMutating(request);
      const candidatePaths: string[] = [];

      if (request.toolName === "file.move") {
        if (typeof request.input.from !== "string" || typeof request.input.to !== "string") {
          return {
            level: "DENIED",
            reasons: ["file.move requires valid 'from' and 'to' string paths"],
            detectedRisks: ["invalid_file_path"],
          };
        }
        candidatePaths.push(request.input.from, request.input.to);
      } else if (request.toolName === "file.list" || request.toolName === "file.search") {
        const target = typeof request.input.path === "string" ? request.input.path : ".";
        candidatePaths.push(target);
      } else if (
        request.toolName === "file.read" ||
        request.toolName === "file.create" ||
        request.toolName === "file.edit" ||
        request.toolName === "file.delete"
      ) {
        if (typeof request.input.path !== "string" || request.input.path.trim().length === 0) {
          return {
            level: "DENIED",
            reasons: [`${request.toolName} requires a non-empty 'path' string`],
            detectedRisks: ["invalid_file_path"],
          };
        }
        candidatePaths.push(request.input.path);
      } else {
        return {
          level: "DENIED",
          reasons: [`Unmapped file operation '${request.toolName}' is denied by default policy`],
          detectedRisks: ["unmapped_operation"],
        };
      }

      let touchesOutsideWorkspace = false;
      let touchesSensitiveConfig = false;

      for (const rawPath of candidatePaths) {
        try {
          const info = inspectWorkspacePath(
            context.workspaceDir,
            context.canonicalWorkingDirectory,
            rawPath,
          );

          if (!info.insideWorkspace) {
            if (!context.securityConfig.allowOutsideWorkspace) {
              return {
                level: "DENIED",
                reasons: [`File path escapes authorized workspace: ${rawPath}`],
                detectedRisks: ["workspace_escape"],
              };
            }
            touchesOutsideWorkspace = true;
          }

          if (info.hasReparsePoint) {
            return {
              level: "DENIED",
              reasons: [
                `Path traverses a symbolic link or NTFS junction inside the workspace: ${rawPath}`,
              ],
              detectedRisks: ["reparse_point_traversal"],
            };
          }

          if (info.isHardlinked && request.toolName !== "file.delete") {
            return {
              level: "DENIED",
              reasons: [
                `Access to hardlinked file (nlink > 1) is blocked to prevent credential aliasing: ${rawPath}`,
              ],
              detectedRisks: ["hardlink_aliasing"],
            };
          }

          if (info.isSensitive) {
            return {
              level: "DENIED",
              reasons: [`Access to sensitive credential/secret file is blocked: ${rawPath}`],
              detectedRisks: ["sensitive_file_access"],
            };
          }

          if (mutating && info.isInternalGit) {
            return {
              level: "DENIED",
              reasons: [`Direct mutation of internal .git directory is blocked: ${rawPath}`],
              detectedRisks: ["internal_git_mutation"],
            };
          }

          if (mutating && info.isWorkspaceRoot) {
            return {
              level: "DENIED",
              reasons: ["Mutating or deleting the workspace root directory is blocked"],
              detectedRisks: ["workspace_root_mutation"],
            };
          }

          if (mutating && info.isSensitiveConfig) {
            touchesSensitiveConfig = true;
          }
        } catch (error) {
          const message =
            error instanceof PolicyDeniedError ? error.message : `Invalid file path: ${rawPath}`;
          return {
            level: "DENIED",
            reasons: [message],
            detectedRisks: ["invalid_file_path"],
          };
        }
      }

      if (touchesOutsideWorkspace) {
        return {
          level: "HUMAN_APPROVAL",
          reasons: ["File operation targets a path outside the workspace"],
          detectedRisks: ["outside_workspace"],
          targetPaths: candidatePaths,
        };
      }

      if (touchesSensitiveConfig) {
        return {
          level: "HUMAN_APPROVAL",
          reasons: ["Modifying SYNAPSE configuration or policy files requires human approval"],
          detectedRisks: ["sensitive_config_modification"],
          targetPaths: candidatePaths,
        };
      }

      switch (request.toolName) {
        case "file.list":
        case "file.read":
        case "file.search":
        case "file.create":
        case "file.edit":
          return {
            level: "AUTO",
            reasons: [`${request.toolName} is permitted within the authorized workspace`],
            detectedRisks: [],
            targetPaths: candidatePaths,
          };
        case "file.move":
          return {
            level: "CONDITIONAL",
            reasons: ["Moving or renaming files requires conditional validation/approval"],
            detectedRisks: ["file_move"],
            targetPaths: candidatePaths,
          };
        case "file.delete": {
          const isRecursive = request.input.recursive === true;
          const level: PermissionLevel = isRecursive
            ? "HUMAN_APPROVAL"
            : context.securityConfig.singleFileDeletePermission;
          return {
            level,
            reasons: [
              isRecursive
                ? "Directory deletion requires explicit human approval"
                : "Single file deletion requires human approval by policy (D-06)",
            ],
            detectedRisks: [isRecursive ? "directory_deletion" : "file_deletion"],
            targetPaths: candidatePaths,
          };
        }
        default:
          return {
            level: "DENIED",
            reasons: [`Unmapped file operation '${request.toolName}' is denied`],
            detectedRisks: ["unmapped_operation"],
          };
      }
    },
  };
}

export function createGitOperationClassifier(): OperationPolicyClassifier {
  return {
    id: "builtin:git",
    supports(request) {
      return request.category === "git";
    },
    isMutating(request) {
      if (
        request.toolName === "git.status" ||
        request.toolName === "git.diff" ||
        request.toolName === "git.log"
      ) {
        return false;
      }
      if (request.toolName === "git.branch" || request.toolName === "git.tag") {
        return request.input.action !== undefined && request.input.action !== "list";
      }
      return true;
    },
    classify(request, context) {
      const input = request.input;

      // Hard block any attempt to smuggle destructive flags via tool input
      if (input.force === true || input.hard === true || input.forceWithLease === true) {
        return {
          level: "DENIED",
          reasons: ["Destructive Git flags (force / hard) are blocked by default policy"],
          detectedRisks: ["git_destructive_flag"],
        };
      }

      try {
        switch (request.toolName) {
          case "git.status":
            return {
              level: "AUTO",
              reasons: ["git.status is a read-only operation within the workspace"],
              detectedRisks: [],
            };

          case "git.diff": {
            const targetPaths: string[] = [];
            if (typeof input.target === "string") {
              assertSafeGitRef(input.target, "diff target");
            }
            if (Array.isArray(input.paths)) {
              const paths = input.paths.filter((p): p is string => typeof p === "string");
              assertSafeGitPathsWithInspector(
                context.workspaceDir,
                context.canonicalWorkingDirectory,
                paths,
                {
                  allowOutsideWorkspace: context.securityConfig.allowOutsideWorkspace,
                  forbidSensitive: true,
                },
                inspectWorkspacePath,
              );
              targetPaths.push(...paths);
            }
            return {
              level: "AUTO",
              reasons: ["git.diff is a read-only operation within the workspace"],
              detectedRisks: [],
              targetPaths,
            };
          }

          case "git.log": {
            if (typeof input.ref === "string") {
              assertSafeGitRef(input.ref, "log ref");
            }
            return {
              level: "AUTO",
              reasons: ["git.log is a read-only operation within the workspace"],
              detectedRisks: [],
            };
          }

          case "git.branch": {
            const action = typeof input.action === "string" ? input.action : "list";
            if (action === "list") {
              return {
                level: "AUTO",
                reasons: ["Listing Git branches is a read-only operation"],
                detectedRisks: [],
              };
            }
            if (typeof input.name !== "string") {
              return {
                level: "DENIED",
                reasons: [`git.branch action '${action}' requires a valid branch name`],
                detectedRisks: ["invalid_git_ref"],
              };
            }
            assertSafeGitRef(input.name, "branch name");
            if (typeof input.startPoint === "string") {
              assertSafeGitRef(input.startPoint, "branch startPoint");
            }
            if (action === "create") {
              return {
                level: "CONDITIONAL",
                reasons: ["Creating a Git branch requires conditional validation"],
                detectedRisks: ["git_branch_create"],
              };
            }
            if (action === "delete") {
              return {
                level: "HUMAN_APPROVAL",
                reasons: ["Deleting a Git branch requires explicit human approval"],
                detectedRisks: ["git_branch_delete"],
              };
            }
            return {
              level: "DENIED",
              reasons: [`Unsupported git.branch action '${action}'`],
              detectedRisks: ["invalid_git_action"],
            };
          }

          case "git.tag": {
            const action = typeof input.action === "string" ? input.action : "list";
            if (action === "list") {
              return {
                level: "AUTO",
                reasons: ["Listing Git tags is a read-only operation"],
                detectedRisks: [],
              };
            }
            if (typeof input.name !== "string") {
              return {
                level: "DENIED",
                reasons: [`git.tag action '${action}' requires a valid tag name`],
                detectedRisks: ["invalid_git_ref"],
              };
            }
            assertSafeGitRef(input.name, "tag name");
            if (typeof input.target === "string") {
              assertSafeGitRef(input.target, "tag target");
            }
            if (action === "create") {
              return {
                level: "CONDITIONAL",
                reasons: ["Creating a Git tag requires conditional validation"],
                detectedRisks: ["git_tag_create"],
              };
            }
            if (action === "delete") {
              return {
                level: "HUMAN_APPROVAL",
                reasons: ["Deleting a Git tag requires explicit human approval"],
                detectedRisks: ["git_tag_delete"],
              };
            }
            return {
              level: "DENIED",
              reasons: [`Unsupported git.tag action '${action}'`],
              detectedRisks: ["invalid_git_action"],
            };
          }

          case "git.init": {
            const branch = typeof input.initialBranch === "string" ? input.initialBranch : "main";
            assertSafeGitRef(branch, "initialBranch");
            return {
              level: "CONDITIONAL",
              reasons: ["Initializing a Git repository requires conditional validation"],
              detectedRisks: ["git_init"],
            };
          }

          case "git.clone": {
            if (typeof input.url !== "string" || typeof input.directory !== "string") {
              return {
                level: "DENIED",
                reasons: ["git.clone requires valid 'url' and 'directory' strings"],
                detectedRisks: ["invalid_git_clone"],
              };
            }
            assertSafeCloneUrl(input.url);
            if (typeof input.branch === "string") {
              assertSafeGitRef(input.branch, "clone branch");
            }
            const dirInfo = inspectWorkspacePath(
              context.workspaceDir,
              context.canonicalWorkingDirectory,
              input.directory,
            );
            if (!dirInfo.insideWorkspace && !context.securityConfig.allowOutsideWorkspace) {
              return {
                level: "DENIED",
                reasons: [
                  `Clone target directory escapes authorized workspace: ${input.directory}`,
                ],
                detectedRisks: ["workspace_escape"],
              };
            }
            return {
              level: dirInfo.insideWorkspace ? "CONDITIONAL" : "HUMAN_APPROVAL",
              reasons: ["Cloning a remote repository requires validation/approval"],
              detectedRisks: ["git_clone"],
              targetPaths: [input.directory],
            };
          }

          case "git.checkout": {
            if (typeof input.target !== "string") {
              return {
                level: "DENIED",
                reasons: ["git.checkout requires a valid target branch or ref"],
                detectedRisks: ["invalid_git_ref"],
              };
            }
            assertSafeGitRef(input.target, "checkout target");
            return {
              level: "CONDITIONAL",
              reasons: ["Switching branches with git.checkout requires conditional validation"],
              detectedRisks: ["git_checkout"],
            };
          }

          case "git.add": {
            if (!Array.isArray(input.paths) || input.paths.length === 0) {
              return {
                level: "DENIED",
                reasons: ["git.add requires a non-empty array of paths"],
                detectedRisks: ["invalid_git_paths"],
              };
            }
            const paths = input.paths.filter((p): p is string => typeof p === "string");
            if (paths.length !== input.paths.length) {
              return {
                level: "DENIED",
                reasons: ["All git.add paths must be strings"],
                detectedRisks: ["invalid_git_paths"],
              };
            }
            assertSafeGitPathsWithInspector(
              context.workspaceDir,
              context.canonicalWorkingDirectory,
              paths,
              {
                allowOutsideWorkspace: context.securityConfig.allowOutsideWorkspace,
                forbidSensitive: true,
              },
              inspectWorkspacePath,
            );
            return {
              level: "CONDITIONAL",
              reasons: ["Staging files with git.add requires conditional validation"],
              detectedRisks: ["git_add"],
              targetPaths: paths,
            };
          }

          case "git.commit": {
            if (typeof input.message !== "string" || input.message.trim().length === 0) {
              return {
                level: "DENIED",
                reasons: ["git.commit requires a non-empty commit message"],
                detectedRisks: ["invalid_commit_message"],
              };
            }
            return {
              level: "CONDITIONAL",
              reasons: ["Creating a Git commit requires conditional validation/approval"],
              detectedRisks: ["git_commit"],
            };
          }

          case "git.pull": {
            const remote = typeof input.remote === "string" ? input.remote : "origin";
            assertSafeGitRef(remote, "pull remote");
            if (typeof input.branch === "string") {
              assertSafeGitRef(input.branch, "pull branch");
            }
            return {
              level: "CONDITIONAL",
              reasons: ["Pulling changes from remote requires conditional validation/approval"],
              detectedRisks: ["git_pull"],
            };
          }

          case "git.push": {
            const remote = typeof input.remote === "string" ? input.remote : "origin";
            assertSafeGitRef(remote, "push remote");
            if (typeof input.branch === "string") {
              assertSafeGitRef(input.branch, "push branch");
            }
            return {
              level: "HUMAN_APPROVAL",
              reasons: ["Publishing commits with git.push requires explicit human approval"],
              detectedRisks: ["git_push"],
            };
          }

          case "git.merge": {
            if (typeof input.branch !== "string") {
              return {
                level: "DENIED",
                reasons: ["git.merge requires a valid branch name"],
                detectedRisks: ["invalid_git_ref"],
              };
            }
            assertSafeGitRef(input.branch, "merge branch");
            return {
              level: "CONDITIONAL",
              reasons: ["Merging a branch requires conditional validation/approval"],
              detectedRisks: ["git_merge"],
            };
          }

          default:
            return {
              level: "DENIED",
              reasons: [`Unmapped Git operation '${request.toolName}' is denied by default policy`],
              detectedRisks: ["unmapped_operation"],
            };
        }
      } catch (error) {
        const reason =
          error instanceof PolicyDeniedError ? error.message : "Git parameter validation failed";
        return {
          level: "DENIED",
          reasons: [reason],
          detectedRisks: ["git_policy_violation"],
        };
      }
    },
  };
}

export function createDefaultOperationPolicyRegistry(): OperationPolicyRegistry {
  const registry = new OperationPolicyRegistry();
  registry.register(createShellOperationClassifier());
  registry.register(createFileOperationClassifier());
  registry.register(createGitOperationClassifier());
  return registry;
}
