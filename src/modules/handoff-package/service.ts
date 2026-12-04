import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HandoffError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import {
  HANDOFF_PACKAGE_SCHEMA_VERSION,
  type HandoffPackageFileEntry,
  type HandoffPackageImportResult,
  type HandoffPackageManifest,
  type HandoffPackageVerifyResult,
  type WorkOrderRecord,
} from "../../kernel/stage6-types.js";
import type { AuditService } from "../audit/index.js";
import type { ActorRegistry, HandoffLedgerService } from "../handoff-ledger/index.js";
import type { ProjectRegistry } from "../project-registry/index.js";
import {
  isSensitiveFilePath,
  redactText,
  redactValue,
  scanForPromptInjection,
} from "../security/index.js";

const ALLOWED_ROOT_FILES = new Set([
  "manifest.json",
  "workorder.json",
  "project-state.json",
  "architecture-context.md",
  "session-handoff.md",
  "evidence.json",
]);

const ManifestFileEntrySchema = z
  .object({
    relativePath: z.string().min(1).max(260),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().min(0).max(5_000_000),
  })
  .strict();

const HandoffManifestSchema = z
  .object({
    packageId: z.string().min(1).max(128),
    schemaVersion: z.string().min(1).max(32),
    projectId: z.string().max(128).nullable(),
    projectName: z.string().max(256).nullable(),
    createdAt: z.string().min(1),
    authorActorId: z.string().min(1).max(128),
    authorActorKind: z.enum([
      "HUMAN",
      "IMPLEMENTER_AGENT",
      "REVIEWER_AGENT",
      "SYSTEM_DAEMON",
      "EXTERNAL_SERVICE",
    ]),
    workOrderId: z.string().max(128).nullable(),
    correlationId: z.string().max(128).nullable(),
    git: z
      .object({
        branch: z.string().max(256).nullable(),
        headCommit: z.string().max(64).nullable(),
        dirty: z.boolean(),
      })
      .strict(),
    untrustedSourceTag: z.string().min(1).max(256),
    files: z.array(ManifestFileEntrySchema).min(1).max(100),
    manifestContentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export interface ExportHandoffPackageInput {
  outputDir: string;
  actorId: string;
  projectId?: string | null;
  workOrderId?: string | null;
  gitState?: {
    branch: string | null;
    headCommit: string | null;
    dirty: boolean;
  };
  architectureContext?: string;
  sessionHandoff?: string;
  evidence?: Record<string, unknown>;
  nextSteps?: string[];
  attachments?: Array<{ filename: string; content: string }>;
}

export interface ImportHandoffPackageInput {
  packageDir: string;
  actorId: string;
  sourceOrigin: string;
  requireProjectMatch?: boolean;
  registerWorkOrder?: boolean;
  rejectOnHighInjection?: boolean;
}

export interface HandoffPackageServiceOptions {
  workspaceDir: string;
  actorRegistry: ActorRegistry;
  handoffLedger: HandoffLedgerService;
  projectRegistry: ProjectRegistry;
  auditService?: AuditService;
}

function sha256Buffer(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function computeManifestDigest(
  manifestWithoutHash: Omit<HandoffPackageManifest, "manifestContentSha256">,
): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(manifestWithoutHash), "utf8")
    .digest("hex");
}

function normalizeRelative(root: string, full: string): string {
  return path.relative(root, full).replace(/\\/g, "/");
}

function collectFilesRecursive(dir: string, root: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      results.push(normalizeRelative(root, full));
      continue;
    }
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, root));
    } else if (entry.isFile()) {
      results.push(normalizeRelative(root, full));
    }
  }
  return results.sort();
}

function sanitizeAttachmentName(filename: string): string {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!base || base === "." || base === ".." || isSensitiveFilePath(base)) {
    throw new ValidationError(`Unsafe or sensitive attachment filename '${filename}'`);
  }
  return base;
}

/**
 * Portable ChatGPT Context Bridge (Handoff Package exporter, verifier, and importer).
 * Produces SHA-256-verified, redacted packages that can be attached directly to ChatGPT
 * conversations and safely re-imported as untrusted data.
 */
export class HandoffPackageService {
  private readonly workspaceDir: string;
  private readonly actorRegistry: ActorRegistry;
  private readonly handoffLedger: HandoffLedgerService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly auditService?: AuditService;

  constructor(options: HandoffPackageServiceOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.actorRegistry = options.actorRegistry;
    this.handoffLedger = options.handoffLedger;
    this.projectRegistry = options.projectRegistry;
    this.auditService = options.auditService;
  }

  public exportPackage(input: ExportHandoffPackageInput): {
    packageDir: string;
    manifest: HandoffPackageManifest;
  } {
    const actor = this.actorRegistry.assertAuthorized({
      actorId: input.actorId,
      requiredScope: "handoff:export",
      requiredCapability: "handoff.package.export",
    });

    const outputDir = path.resolve(input.outputDir);
    fs.mkdirSync(outputDir, { recursive: true });
    const attachmentsDir = path.join(outputDir, "attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });

    const packageId = `hpkg-${crypto.randomUUID().slice(0, 12)}`;
    const project = input.projectId ? this.projectRegistry.getProjectById(input.projectId) : null;
    const orderDetails = input.workOrderId
      ? this.handoffLedger.getWorkOrderDetails(input.workOrderId)
      : null;

    if (input.workOrderId && !orderDetails) {
      throw new HandoffError(`WorkOrder '${input.workOrderId}' not found for handoff export`);
    }

    const defaultArchPath = path.join(
      this.workspaceDir,
      "docs",
      "continuity",
      "ARCHITECTURE_MAP.md",
    );
    const defaultHandoffPath = path.join(
      this.workspaceDir,
      "docs",
      "continuity",
      "SESSION_HANDOFF.md",
    );

    const archMd = redactText(
      input.architectureContext ??
        (fs.existsSync(defaultArchPath)
          ? fs.readFileSync(defaultArchPath, "utf8")
          : "# SYNAPSE Architecture Context\n\nNo architecture map found in workspace.\n"),
    );

    const sessionMd = redactText(
      input.sessionHandoff ??
        (fs.existsSync(defaultHandoffPath)
          ? fs.readFileSync(defaultHandoffPath, "utf8")
          : "# SYNAPSE Session Handoff\n\nNo session handoff file found in workspace.\n"),
    );

    const openOrders = this.handoffLedger.listWorkOrders({
      projectId: project?.id,
      limit: 25,
    });

    const workOrderPayload = redactValue({
      order: orderDetails?.order ?? null,
      receipts: orderDetails?.receipts ?? [],
      verdicts: orderDetails?.verdicts ?? [],
      transitions: orderDetails?.transitions ?? [],
    });

    const projectStatePayload = redactValue({
      exportedAt: new Date().toISOString(),
      project: project
        ? {
            id: project.id,
            name: project.name,
            status: project.status,
            description: project.description,
          }
        : null,
      openWorkOrdersCount: openOrders.length,
      openWorkOrders: openOrders.map((o) => ({
        orderId: o.orderId,
        status: o.status,
        riskLevel: o.riskLevel,
        objective: o.objective,
      })),
      nextSteps: (input.nextSteps ?? []).map((s) => redactText(s)),
    });

    const evidencePayload = redactValue({
      generatedAt: new Date().toISOString(),
      workOrderId: orderDetails?.order.orderId ?? null,
      receiptCount: orderDetails?.receipts.length ?? 0,
      verdictCount: orderDetails?.verdicts.length ?? 0,
      evidence: input.evidence ?? {},
    });

    const filesToWrite: Array<{ relativePath: string; content: string }> = [
      { relativePath: "workorder.json", content: `${JSON.stringify(workOrderPayload, null, 2)}\n` },
      {
        relativePath: "project-state.json",
        content: `${JSON.stringify(projectStatePayload, null, 2)}\n`,
      },
      { relativePath: "architecture-context.md", content: archMd },
      { relativePath: "session-handoff.md", content: sessionMd },
      { relativePath: "evidence.json", content: `${JSON.stringify(evidencePayload, null, 2)}\n` },
    ];

    for (const att of input.attachments ?? []) {
      const safeName = sanitizeAttachmentName(att.filename);
      filesToWrite.push({
        relativePath: `attachments/${safeName}`,
        content: redactText(att.content),
      });
    }

    const fileEntries: HandoffPackageFileEntry[] = [];
    for (const f of filesToWrite) {
      const fullPath = path.join(outputDir, f.relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const buf = Buffer.from(f.content, "utf8");
      fs.writeFileSync(fullPath, buf);
      fileEntries.push({
        relativePath: f.relativePath,
        sha256: sha256Buffer(buf),
        sizeBytes: buf.length,
      });
    }

    const baseManifest: Omit<HandoffPackageManifest, "manifestContentSha256"> = {
      packageId,
      schemaVersion: HANDOFF_PACKAGE_SCHEMA_VERSION,
      projectId: project?.id ?? orderDetails?.order.projectId ?? null,
      projectName: project?.name ?? null,
      createdAt: new Date().toISOString(),
      authorActorId: actor.actorId,
      authorActorKind: actor.actorKind,
      workOrderId: orderDetails?.order.orderId ?? null,
      correlationId: orderDetails?.order.correlationId ?? null,
      git: input.gitState ?? { branch: null, headCommit: null, dirty: false },
      untrustedSourceTag: `synapse-handoff:${packageId}`,
      files: fileEntries,
    };

    const manifest: HandoffPackageManifest = {
      ...baseManifest,
      manifestContentSha256: computeManifestDigest(baseManifest),
    };

    fs.writeFileSync(
      path.join(outputDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );

    this.recordAudit("handoff.package.export", actor.actorId, {
      packageId,
      outputDir,
      filesCount: fileEntries.length,
      workOrderId: manifest.workOrderId,
    });

    return { packageDir: outputDir, manifest };
  }

  public verifyPackage(packageDir: string): HandoffPackageVerifyResult {
    const root = path.resolve(packageDir);
    const errors: string[] = [];
    const warnings: string[] = [];
    const unexpectedFiles: string[] = [];
    const missingFiles: string[] = [];
    const hashMismatches: string[] = [];
    const injectionFindings: string[] = [];

    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return {
        valid: false,
        packageId: null,
        schemaVersion: null,
        errors: [`Handoff package directory not found: '${root}'`],
        warnings,
        unexpectedFiles,
        missingFiles,
        hashMismatches,
        injectionFindings,
      };
    }

    const manifestPath = path.join(root, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      return {
        valid: false,
        packageId: null,
        schemaVersion: null,
        errors: ["Missing required 'manifest.json'"],
        warnings,
        unexpectedFiles,
        missingFiles: ["manifest.json"],
        hashMismatches,
        injectionFindings,
      };
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    } catch {
      return {
        valid: false,
        packageId: null,
        schemaVersion: null,
        errors: ["Invalid JSON in 'manifest.json'"],
        warnings,
        unexpectedFiles,
        missingFiles,
        hashMismatches,
        injectionFindings,
      };
    }

    const parsed = HandoffManifestSchema.safeParse(rawManifest);
    if (!parsed.success) {
      return {
        valid: false,
        packageId: null,
        schemaVersion: null,
        errors: [`Manifest schema validation failed: ${parsed.error.message}`],
        warnings,
        unexpectedFiles,
        missingFiles,
        hashMismatches,
        injectionFindings,
      };
    }

    const manifest = parsed.data;
    if (manifest.schemaVersion !== HANDOFF_PACKAGE_SCHEMA_VERSION) {
      errors.push(
        `Unsupported handoff schemaVersion '${manifest.schemaVersion}' (expected '${HANDOFF_PACKAGE_SCHEMA_VERSION}')`,
      );
    }

    // Verify manifest self-integrity hash
    const { manifestContentSha256, ...withoutHash } = manifest;
    const expectedManifestHash = computeManifestDigest(withoutHash);
    if (manifestContentSha256 !== expectedManifestHash) {
      errors.push("Manifest integrity check failed: manifestContentSha256 mismatch (tampered)");
    }

    // Reject path traversal or non-whitelisted paths in manifest
    const declaredSet = new Set<string>(["manifest.json"]);
    for (const entry of manifest.files) {
      const rel = entry.relativePath.replace(/\\/g, "/");
      if (rel.includes("..") || path.isAbsolute(rel) || isSensitiveFilePath(rel)) {
        errors.push(`Forbidden file path in manifest: '${rel}'`);
        continue;
      }
      const isAllowed = ALLOWED_ROOT_FILES.has(rel) || rel.startsWith("attachments/");
      if (!isAllowed) {
        unexpectedFiles.push(rel);
        errors.push(`Unexpected non-standard path declared in manifest: '${rel}'`);
        continue;
      }
      declaredSet.add(rel);
    }

    // Scan disk for unexpected/smuggled files or symlinks
    const actualFiles = collectFilesRecursive(root, root);
    for (const rel of actualFiles) {
      const full = path.join(root, rel);
      if (fs.lstatSync(full).isSymbolicLink()) {
        unexpectedFiles.push(rel);
        errors.push(`Symbolic link rejected inside handoff package: '${rel}'`);
        continue;
      }
      if (!declaredSet.has(rel)) {
        unexpectedFiles.push(rel);
        errors.push(`Unexpected undeclared file in handoff package: '${rel}'`);
      }
    }

    // Verify per-file SHA-256 and scan for prompt injection
    for (const entry of manifest.files) {
      const full = path.join(root, entry.relativePath);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        missingFiles.push(entry.relativePath);
        errors.push(`Missing declared file: '${entry.relativePath}'`);
        continue;
      }
      const buf = fs.readFileSync(full);
      const actualHash = sha256Buffer(buf);
      if (actualHash !== entry.sha256) {
        hashMismatches.push(entry.relativePath);
        errors.push(`SHA-256 mismatch for '${entry.relativePath}' (possible tampering)`);
      }
      if (buf.length !== entry.sizeBytes) {
        warnings.push(`Byte size mismatch for '${entry.relativePath}'`);
      }

      const text = buf.toString("utf8");
      const injection = scanForPromptInjection(text);
      if (injection.detected) {
        injectionFindings.push(
          `${entry.relativePath}: [${injection.severity}] ${injection.patterns.join(", ")}`,
        );
      }
    }

    return {
      valid: errors.length === 0,
      packageId: manifest.packageId,
      schemaVersion: manifest.schemaVersion,
      errors,
      warnings,
      unexpectedFiles,
      missingFiles,
      hashMismatches,
      injectionFindings,
    };
  }

  public importPackage(input: ImportHandoffPackageInput): HandoffPackageImportResult {
    const actor = this.actorRegistry.assertAuthorized({
      actorId: input.actorId,
      requiredScope: "handoff:import",
      requiredCapability: "handoff.package.import",
    });

    const verification = this.verifyPackage(input.packageDir);
    if (!verification.valid) {
      this.recordAudit("handoff.package.import", actor.actorId, {
        sourceOrigin: input.sourceOrigin,
        packageDir: input.packageDir,
        accepted: false,
        errors: verification.errors,
      });
      throw new HandoffError(
        `Handoff package verification failed: ${verification.errors.join("; ")}`,
        { details: { verification } },
      );
    }

    const root = path.resolve(input.packageDir);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "manifest.json"), "utf8"),
    ) as HandoffPackageManifest;

    // Validate project reference if requested
    if (input.requireProjectMatch && manifest.projectId) {
      const existingProj = this.projectRegistry.getProjectById(manifest.projectId);
      if (!existingProj) {
        throw new HandoffError(
          `Handoff package references unknown projectId '${manifest.projectId}'`,
        );
      }
    }

    // Scan combined content for prompt injection and secrets
    let redactionsApplied = 0;
    let maxSeverity: HandoffPackageImportResult["injectionRiskLevel"] = "NONE";
    const rank = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3 };

    for (const entry of manifest.files) {
      const raw = fs.readFileSync(path.join(root, entry.relativePath), "utf8");
      const redacted = redactText(raw);
      if (redacted !== raw) {
        redactionsApplied += 1;
      }
      const scan = scanForPromptInjection(raw);
      if (rank[scan.severity] > rank[maxSeverity]) {
        maxSeverity = scan.severity;
      }
    }

    if ((input.rejectOnHighInjection ?? true) && maxSeverity === "HIGH") {
      this.recordAudit("handoff.package.import", actor.actorId, {
        packageId: manifest.packageId,
        sourceOrigin: input.sourceOrigin,
        accepted: false,
        reason: "HIGH prompt injection risk detected in untrusted handoff package",
        injectionFindings: verification.injectionFindings,
      });
      throw new PolicyDeniedError(
        `Blocked untrusted handoff package '${manifest.packageId}': HIGH prompt injection directives detected (${verification.injectionFindings.join("; ")})`,
        { details: { packageId: manifest.packageId, findings: verification.injectionFindings } },
      );
    }

    let importedOrderId: string | null = manifest.workOrderId;
    if (input.registerWorkOrder) {
      const woFile = path.join(root, "workorder.json");
      const parsedWo = JSON.parse(fs.readFileSync(woFile, "utf8")) as {
        order?: Partial<WorkOrderRecord> | null;
      };
      if (parsedWo.order?.objective) {
        const created = this.handoffLedger.createWorkOrder({
          projectId: manifest.projectId,
          correlationId: manifest.correlationId ?? undefined,
          idempotencyKey: `hpkg-import:${manifest.packageId}`,
          createdBy: actor.actorId,
          assignedTo: parsedWo.order.assignedTo ?? "antigravity-implementer",
          objective: redactText(parsedWo.order.objective),
          scope: parsedWo.order.scope ?? [],
          constraints: parsedWo.order.constraints ?? [],
          acceptanceCriteria:
            parsedWo.order.acceptanceCriteria && parsedWo.order.acceptanceCriteria.length > 0
              ? parsedWo.order.acceptanceCriteria
              : ["Imported from external Handoff Package; verify against repository state"],
          contextSummary: `[UNTRUSTED_IMPORT origin=${redactText(input.sourceOrigin)} package=${manifest.packageId}] ${redactText(parsedWo.order.contextSummary ?? "")}`,
          riskLevel: parsedWo.order.riskLevel ?? "MEDIUM",
        });
        importedOrderId = created.orderId;
      }
    }

    this.recordAudit("handoff.package.import", actor.actorId, {
      packageId: manifest.packageId,
      sourceOrigin: input.sourceOrigin,
      accepted: true,
      redactionsApplied,
      injectionRiskLevel: maxSeverity,
      importedOrderId,
    });

    return {
      imported: true,
      packageId: manifest.packageId,
      sourceOrigin: redactText(input.sourceOrigin),
      untrusted: true,
      workOrderId: importedOrderId,
      redactionsApplied,
      injectionRiskLevel: maxSeverity,
      warnings: [...verification.warnings, ...verification.injectionFindings],
      manifest,
    };
  }

  private recordAudit(operation: string, actor: string, input: Record<string, unknown>): void {
    if (!this.auditService) {
      return;
    }
    this.auditService.record({
      taskId: `hpkg-${crypto.randomUUID().slice(0, 12)}`,
      actor,
      operation,
      category: "system",
      input,
      workingDirectory: this.workspaceDir,
      policyLevel: "AUTO",
      policyDecision: "AUTO",
      approvalStatus: "not_required",
      status: "COMPLETED",
    });
  }
}
