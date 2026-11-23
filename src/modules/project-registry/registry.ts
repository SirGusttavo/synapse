import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ProjectError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { ProjectMetadata, ProjectRecord, ProjectStatus } from "../../kernel/work-types.js";
import type { IProjectRepository, ProjectListFilter } from "../../storage/index.js";
import {
  isPathWithinWorkspace,
  loadWorkspacePolicy,
  type PolicyDocument,
  redactText,
  redactValue,
  resolveCanonicalPath,
} from "../security/index.js";
import {
  type RegisterProjectInput,
  RegisterProjectInputSchema,
  type UpdateProjectInput,
  UpdateProjectInputSchema,
} from "./schemas.js";

const UNC_OR_DEVICE_PREFIX = /^[/\\]{2}/;

export interface ProjectDirectoryCheck {
  projectId: string;
  rootPath: string;
  valid: boolean;
  exists: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  policyValid: boolean;
  policyFilePath: string | null;
  reason: string | null;
}

export interface AuthorizedProjectWorkspace {
  project: ProjectRecord;
  canonicalRootPath: string;
  projectPolicy: PolicyDocument | null;
  policyFilePath: string | null;
}

export interface IProjectRegistry {
  registerProject(input: RegisterProjectInput): ProjectRecord;
  getProjectById(id: string): ProjectRecord | null;
  getProjectOrThrow(id: string): ProjectRecord;
  resolveProjectByPath(candidatePath: string): ProjectRecord | null;
  listProjects(filter?: ProjectListFilter): ProjectRecord[];
  updateProject(id: string, patch: UpdateProjectInput): ProjectRecord;
  archiveProject(id: string): ProjectRecord;
  deactivateProject(id: string): ProjectRecord;
  activateProject(id: string): ProjectRecord;
  verifyProjectDirectory(id: string): ProjectDirectoryCheck;
  resolveAuthorizedWorkspace(id: string): AuthorizedProjectWorkspace;
  assertPathIsolatedToProject(projectId: string, candidatePath: string): string;
}

export interface ProjectRegistryOptions {
  repository: IProjectRepository;
  eventBus?: SynapseEventBus;
}

function validateAndCanonicalizeRootPath(rawPath: string): {
  canonicalPath: string;
  policyFilePath: string | null;
  projectPolicy: PolicyDocument | null;
} {
  if (rawPath.includes("\0")) {
    throw new ProjectError("Project rootPath contains an invalid null byte", {
      details: { rootPath: rawPath },
    });
  }

  const resolved = path.resolve(rawPath);
  if (UNC_OR_DEVICE_PREFIX.test(rawPath) || UNC_OR_DEVICE_PREFIX.test(resolved)) {
    throw new ProjectError("UNC and device paths are not permitted as project rootPath", {
      details: { rootPath: rawPath },
    });
  }

  if (!fs.existsSync(resolved)) {
    throw new ProjectError(`Project directory does not exist: ${resolved}`, {
      details: { rootPath: resolved },
    });
  }

  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) {
    throw new ProjectError(`Project rootPath cannot be a symbolic link or junction: ${resolved}`, {
      details: { rootPath: resolved },
    });
  }

  if (!lstat.isDirectory()) {
    throw new ProjectError(`Project rootPath must be a directory: ${resolved}`, {
      details: { rootPath: resolved },
    });
  }

  const canonicalPath = resolveCanonicalPath(resolved);
  if (UNC_OR_DEVICE_PREFIX.test(canonicalPath)) {
    throw new ProjectError("Canonical project rootPath resolves to a forbidden UNC/device path", {
      details: { rootPath: canonicalPath },
    });
  }

  // Fail-closed validation of project-local .synapse/policy.jsonc if present
  const policyResult = loadWorkspacePolicy(canonicalPath);

  return {
    canonicalPath,
    policyFilePath: policyResult.policyFilePath,
    projectPolicy: policyResult.policy,
  };
}

function sanitizeMetadata(metadata: ProjectMetadata): ProjectMetadata {
  return redactValue(metadata) as ProjectMetadata;
}

export class ProjectRegistry implements IProjectRegistry {
  private readonly repository: IProjectRepository;
  private readonly eventBus?: SynapseEventBus;

  constructor(options: ProjectRegistryOptions) {
    this.repository = options.repository;
    this.eventBus = options.eventBus;
  }

  public registerProject(input: RegisterProjectInput): ProjectRecord {
    const parsed = RegisterProjectInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid project registration input", {
        details: { issues: parsed.error.issues },
      });
    }

    const { canonicalPath, policyFilePath } = validateAndCanonicalizeRootPath(parsed.data.rootPath);

    const existingByPath = this.repository.findByRootPath(canonicalPath);
    if (existingByPath) {
      throw new ProjectError(
        `A project is already registered for directory '${canonicalPath}' (id: ${existingByPath.id})`,
        {
          details: { existingProjectId: existingByPath.id, rootPath: canonicalPath },
        },
      );
    }

    const id = parsed.data.id ?? crypto.randomUUID();
    if (this.repository.findById(id)) {
      throw new ProjectError(`Project with id '${id}' already exists`, {
        details: { projectId: id },
      });
    }

    const now = new Date().toISOString();
    const record: ProjectRecord = {
      id,
      name: redactText(parsed.data.name),
      rootPath: canonicalPath,
      description: redactText(parsed.data.description),
      status: "ACTIVE",
      policyFilePath,
      metadata: sanitizeMetadata(parsed.data.metadata),
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    };

    this.repository.create(record);
    this.eventBus?.emit("project:updated", record);
    return record;
  }

  public getProjectById(id: string): ProjectRecord | null {
    return this.repository.findById(id);
  }

  public getProjectOrThrow(id: string): ProjectRecord {
    const project = this.repository.findById(id);
    if (!project) {
      throw new ProjectError(`Project '${id}' not found`, {
        details: { projectId: id },
      });
    }
    return project;
  }

  public resolveProjectByPath(candidatePath: string): ProjectRecord | null {
    if (
      !candidatePath ||
      candidatePath.includes("\0") ||
      UNC_OR_DEVICE_PREFIX.test(candidatePath)
    ) {
      return null;
    }

    const resolvedCandidate = path.resolve(candidatePath);
    const projects = this.repository.list({ includeArchived: true });

    let bestMatch: ProjectRecord | null = null;
    for (const project of projects) {
      if (!fs.existsSync(project.rootPath)) {
        continue;
      }
      if (isPathWithinWorkspace(project.rootPath, resolvedCandidate)) {
        if (!bestMatch || project.rootPath.length > bestMatch.rootPath.length) {
          bestMatch = project;
        }
      }
    }

    return bestMatch;
  }

  public listProjects(filter: ProjectListFilter = {}): ProjectRecord[] {
    return this.repository.list(filter);
  }

  public updateProject(id: string, patch: UpdateProjectInput): ProjectRecord {
    const parsed = UpdateProjectInputSchema.safeParse(patch);
    if (!parsed.success) {
      throw new ValidationError("Invalid project update input", {
        details: { projectId: id, issues: parsed.error.issues },
      });
    }

    const existing = this.getProjectOrThrow(id);
    const now = new Date().toISOString();
    const nextStatus: ProjectStatus = parsed.data.status ?? existing.status;
    const archivedAt =
      nextStatus === "ARCHIVED"
        ? (existing.archivedAt ?? now)
        : parsed.data.status !== undefined
          ? null
          : existing.archivedAt;

    let policyFilePath = existing.policyFilePath;
    if (fs.existsSync(existing.rootPath)) {
      const policyResult = loadWorkspacePolicy(existing.rootPath);
      policyFilePath = policyResult.policyFilePath;
    }

    const updated: ProjectRecord = {
      ...existing,
      name: parsed.data.name !== undefined ? redactText(parsed.data.name) : existing.name,
      description:
        parsed.data.description !== undefined
          ? redactText(parsed.data.description)
          : existing.description,
      status: nextStatus,
      policyFilePath,
      metadata:
        parsed.data.metadata !== undefined
          ? sanitizeMetadata({ ...existing.metadata, ...parsed.data.metadata })
          : existing.metadata,
      updatedAt: now,
      archivedAt,
    };

    this.repository.update(updated);
    this.eventBus?.emit("project:updated", updated);
    return updated;
  }

  public archiveProject(id: string): ProjectRecord {
    return this.updateProject(id, { status: "ARCHIVED" });
  }

  public deactivateProject(id: string): ProjectRecord {
    return this.updateProject(id, { status: "INACTIVE" });
  }

  public activateProject(id: string): ProjectRecord {
    const existing = this.getProjectOrThrow(id);
    validateAndCanonicalizeRootPath(existing.rootPath);
    return this.updateProject(id, { status: "ACTIVE" });
  }

  public verifyProjectDirectory(id: string): ProjectDirectoryCheck {
    const project = this.getProjectOrThrow(id);
    const rootPath = project.rootPath;

    if (!fs.existsSync(rootPath)) {
      return {
        projectId: project.id,
        rootPath,
        valid: false,
        exists: false,
        isDirectory: false,
        isSymlink: false,
        policyValid: false,
        policyFilePath: project.policyFilePath,
        reason: "Project root directory no longer exists",
      };
    }

    const lstat = fs.lstatSync(rootPath);
    if (lstat.isSymbolicLink()) {
      return {
        projectId: project.id,
        rootPath,
        valid: false,
        exists: true,
        isDirectory: lstat.isDirectory(),
        isSymlink: true,
        policyValid: false,
        policyFilePath: project.policyFilePath,
        reason: "Project root path is a symbolic link or junction",
      };
    }

    if (!lstat.isDirectory()) {
      return {
        projectId: project.id,
        rootPath,
        valid: false,
        exists: true,
        isDirectory: false,
        isSymlink: false,
        policyValid: false,
        policyFilePath: project.policyFilePath,
        reason: "Project root path is not a directory",
      };
    }

    try {
      const policyResult = loadWorkspacePolicy(rootPath);
      return {
        projectId: project.id,
        rootPath,
        valid: true,
        exists: true,
        isDirectory: true,
        isSymlink: false,
        policyValid: true,
        policyFilePath: policyResult.policyFilePath,
        reason: null,
      };
    } catch (error) {
      return {
        projectId: project.id,
        rootPath,
        valid: false,
        exists: true,
        isDirectory: true,
        isSymlink: false,
        policyValid: false,
        policyFilePath: project.policyFilePath,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public resolveAuthorizedWorkspace(id: string): AuthorizedProjectWorkspace {
    const project = this.getProjectOrThrow(id);
    if (project.status !== "ACTIVE") {
      throw new ProjectError(
        `Project '${project.id}' is not ACTIVE (current status: ${project.status})`,
        {
          details: { projectId: project.id, status: project.status },
        },
      );
    }

    const validated = validateAndCanonicalizeRootPath(project.rootPath);
    return {
      project,
      canonicalRootPath: validated.canonicalPath,
      projectPolicy: validated.projectPolicy,
      policyFilePath: validated.policyFilePath,
    };
  }

  public assertPathIsolatedToProject(projectId: string, candidatePath: string): string {
    const workspace = this.resolveAuthorizedWorkspace(projectId);
    const resolved = path.resolve(workspace.canonicalRootPath, candidatePath);
    if (!isPathWithinWorkspace(workspace.canonicalRootPath, resolved)) {
      throw new ProjectError(
        `Path '${candidatePath}' escapes isolated workspace of project '${projectId}'`,
        {
          details: {
            projectId,
            projectRootPath: workspace.canonicalRootPath,
            candidatePath: resolved,
          },
        },
      );
    }
    return resolveCanonicalPath(resolved);
  }
}
