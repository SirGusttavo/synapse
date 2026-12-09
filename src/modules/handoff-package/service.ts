import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HandoffError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import {
  HANDOFF_PACKAGE_SCHEMA_VERSION_V1,
  HANDOFF_PACKAGE_SCHEMA_VERSION_V2,
  type HandoffPackageFileEntry,
  type HandoffPackageImportResult,
  type HandoffPackageManifest,
  type HandoffPackageSignature,
  type HandoffPackageVerifyResult,
  type HandoffTrustStatus,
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
import { canonicalizeJson, type HandoffSigningKeyManager } from "./signing-keys.js";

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

const ManifestSignatureSchema = z
  .object({
    algorithm: z.literal("Ed25519"),
    keyId: z.string().min(1).max(128),
    signerActorId: z.string().min(1).max(128),
    publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    signedAt: z.string().min(1),
    canonicalPayloadSha256: z.string().regex(/^[0-9a-f]{64}$/),
    signatureBase64: z.string().min(32).max(512),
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
    signature: ManifestSignatureSchema.optional(),
  })
  .strict();

export interface ExportHandoffPackageInput {
  outputDir: string;
  actorId: string;
  projectId?: string | null;
  workOrderId?: string | null;
  /** Ed25519 keyId from HandoffSigningKeyManager to produce a signed schema v2.0.0 package. */
  signingKeyId?: string | null;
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
  /** When true, rejects unsigned legacy v1.0.0 packages (enforces Ed25519 cryptographic authenticity). */
  requireSignature?: boolean;
  /** Explicit opt-in for importing legacy v1.0.0 unsigned packages as UNVERIFIED_LEGACY (default true unless requireSignature is true). */
  allowUnsignedLegacy?: boolean;
  /** Prevents importing the same packageId more than once (default true). */
  rejectReplay?: boolean;
}

export interface HandoffPackageServiceOptions {
  workspaceDir: string;
  actorRegistry: ActorRegistry;
  handoffLedger: HandoffLedgerService;
  projectRegistry: ProjectRegistry;
  signingKeyManager?: HandoffSigningKeyManager;
  auditService?: AuditService;
}

function sha256Buffer(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function computeManifestDigest(
  manifestWithoutHash: Omit<HandoffPackageManifest, "manifestContentSha256" | "signature">,
): string {
  return crypto
    .createHash("sha256")
    .update(canonicalizeJson(manifestWithoutHash), "utf8")
    .digest("hex");
}

function computeLegacyV1Digest(
  manifestWithoutHash: Omit<HandoffPackageManifest, "manifestContentSha256" | "signature">,
): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(manifestWithoutHash), "utf8")
    .digest("hex");
}

function buildSignedCanonicalPayload(manifest: HandoffPackageManifest, signedAt: string): string {
  const { signature: _omit, ...unsignedBody } = manifest;
  return canonicalizeJson({
    domain: "synapse-handoff-package-v2",
    signedAt,
    manifest: unsignedBody,
  });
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
 * Supports:
 *  - Schema v2.0.0: Ed25519 cryptographic signature over canonicalized manifest + SHA-256 file digests
 *    (defeats hash-recalculation tampering by an attacker without the private key).
 *  - Schema v1.0.0: Explicit legacy compatibility policy (imported strictly as UNVERIFIED_LEGACY).
 */
export class HandoffPackageService {
  private readonly workspaceDir: string;
  private readonly actorRegistry: ActorRegistry;
  private readonly handoffLedger: HandoffLedgerService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly signingKeyManager?: HandoffSigningKeyManager;
  private readonly auditService?: AuditService;

  constructor(options: HandoffPackageServiceOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.actorRegistry = options.actorRegistry;
    this.handoffLedger = options.handoffLedger;
    this.projectRegistry = options.projectRegistry;
    this.signingKeyManager = options.signingKeyManager;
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

    const isSigned = Boolean(input.signingKeyId?.trim());
    if (isSigned && !this.signingKeyManager) {
      throw new HandoffError("HandoffSigningKeyManager is not configured for signed exports");
    }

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

    const baseManifest: Omit<HandoffPackageManifest, "manifestContentSha256" | "signature"> = {
      packageId,
      schemaVersion: isSigned
        ? HANDOFF_PACKAGE_SCHEMA_VERSION_V2
        : HANDOFF_PACKAGE_SCHEMA_VERSION_V1,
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

    if (isSigned && input.signingKeyId && this.signingKeyManager) {
      const signedAt = new Date().toISOString();
      const canonicalPayload = buildSignedCanonicalPayload(manifest, signedAt);
      const canonicalPayloadSha256 = crypto
        .createHash("sha256")
        .update(canonicalPayload, "utf8")
        .digest("hex");

      const { signatureBase64, key } = this.signingKeyManager.signCanonicalPayload({
        keyId: input.signingKeyId.trim(),
        signerActorId: actor.actorId,
        canonicalPayload,
      });

      const signature: HandoffPackageSignature = {
        algorithm: "Ed25519",
        keyId: key.keyId,
        signerActorId: actor.actorId,
        publicKeyFingerprint: key.publicKeyFingerprint,
        signedAt,
        canonicalPayloadSha256,
        signatureBase64,
      };
      manifest.signature = signature;
    }

    fs.writeFileSync(
      path.join(outputDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );

    this.recordAudit("handoff.package.export", actor.actorId, {
      packageId,
      schemaVersion: manifest.schemaVersion,
      signed: Boolean(manifest.signature),
      keyId: manifest.signature?.keyId ?? null,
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

    const failResult = (
      errs: string[],
      extra?: Partial<HandoffPackageVerifyResult>,
    ): HandoffPackageVerifyResult => ({
      valid: false,
      trustStatus: "REJECTED",
      signatureValid: false,
      signerActorId: null,
      keyId: null,
      publicKeyFingerprint: null,
      packageId: null,
      schemaVersion: null,
      errors: errs,
      warnings,
      unexpectedFiles,
      missingFiles,
      hashMismatches,
      injectionFindings,
      ...extra,
    });

    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return failResult([`Handoff package directory not found: '${root}'`]);
    }

    const manifestPath = path.join(root, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      missingFiles.push("manifest.json");
      return failResult(["Missing required 'manifest.json'"]);
    }

    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
    } catch {
      return failResult(["Invalid JSON in 'manifest.json'"]);
    }

    const parsed = HandoffManifestSchema.safeParse(rawManifest);
    if (!parsed.success) {
      return failResult([`Manifest schema validation failed: ${parsed.error.message}`]);
    }

    const manifest = parsed.data;
    const isV1 = manifest.schemaVersion === HANDOFF_PACKAGE_SCHEMA_VERSION_V1;
    const isV2 = manifest.schemaVersion === HANDOFF_PACKAGE_SCHEMA_VERSION_V2;
    if (!isV1 && !isV2) {
      errors.push(
        `Unsupported handoff schemaVersion '${manifest.schemaVersion}' (expected '${HANDOFF_PACKAGE_SCHEMA_VERSION_V1}' or '${HANDOFF_PACKAGE_SCHEMA_VERSION_V2}')`,
      );
    }
    if (isV1 && manifest.signature) {
      errors.push("Schema v1.0.0 must not contain a v2.0.0 signature block");
    }
    if (isV2 && !manifest.signature) {
      errors.push("Schema v2.0.0 requires an Ed25519 signature block");
    }

    // Verify manifest content SHA-256 (supports canonical digest + legacy v1 JSON.stringify digest)
    const { manifestContentSha256, signature: sigBlock, ...withoutHash } = manifest;
    const expectedCanonicalHash = computeManifestDigest(withoutHash);
    const expectedLegacyHash = isV1 ? computeLegacyV1Digest(withoutHash) : null;
    if (
      manifestContentSha256 !== expectedCanonicalHash &&
      manifestContentSha256 !== expectedLegacyHash
    ) {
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

    // Cryptographic Ed25519 authenticity verification for v2.0.0
    let signatureValid = false;
    let trustStatus: HandoffTrustStatus = "REJECTED";

    if (isV2 && sigBlock) {
      if (!this.signingKeyManager) {
        errors.push("Cannot verify Ed25519 signature: HandoffSigningKeyManager not configured");
      } else {
        if (sigBlock.signerActorId !== manifest.authorActorId) {
          errors.push(
            `Signer mismatch: signature.signerActorId ('${sigBlock.signerActorId}') does not match manifest.authorActorId ('${manifest.authorActorId}')`,
          );
        }
        const canonicalPayload = buildSignedCanonicalPayload(manifest, sigBlock.signedAt);
        const actualCanonicalSha = crypto
          .createHash("sha256")
          .update(canonicalPayload, "utf8")
          .digest("hex");
        if (actualCanonicalSha !== sigBlock.canonicalPayloadSha256) {
          errors.push(
            "Signed canonical payload SHA-256 mismatch (manifest tampered after signing)",
          );
        }
        const sigCheck = this.signingKeyManager.verifySignature({
          keyId: sigBlock.keyId,
          signerActorId: sigBlock.signerActorId,
          publicKeyFingerprint: sigBlock.publicKeyFingerprint,
          canonicalPayload,
          signatureBase64: sigBlock.signatureBase64,
        });
        if (!sigCheck.valid) {
          errors.push(sigCheck.reason ?? "Ed25519 cryptographic signature invalid");
        } else {
          signatureValid = true;
        }
      }
    } else if (isV1) {
      warnings.push(
        "Legacy schema v1.0.0 package has SHA-256 integrity only and NO cryptographic authenticity signature (UNVERIFIED_LEGACY).",
      );
    }

    if (errors.length === 0) {
      trustStatus = isV2 && signatureValid ? "VERIFIED_SIGNED" : "UNVERIFIED_LEGACY";
    }

    return {
      valid: errors.length === 0,
      trustStatus,
      signatureValid,
      signerActorId: sigBlock?.signerActorId ?? null,
      keyId: sigBlock?.keyId ?? null,
      publicKeyFingerprint: sigBlock?.publicKeyFingerprint ?? null,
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
        trustStatus: verification.trustStatus,
        errors: verification.errors,
      });
      throw new HandoffError(
        `Handoff package verification failed: ${verification.errors.join("; ")}`,
        { details: { verification } },
      );
    }

    // Fail-closed by default: cryptographic Ed25519 signature required unless caller explicitly opts in to unsigned v1.0.0 legacy
    const allowUnsignedLegacy = input.allowUnsignedLegacy ?? false;
    const requireSignature = input.requireSignature ?? !allowUnsignedLegacy;
    if (
      verification.trustStatus === "UNVERIFIED_LEGACY" &&
      (requireSignature || !allowUnsignedLegacy)
    ) {
      this.recordAudit("handoff.package.import", actor.actorId, {
        packageId: verification.packageId,
        sourceOrigin: input.sourceOrigin,
        accepted: false,
        reason: "Unsigned legacy v1.0.0 package rejected by requireSignature policy",
      });
      throw new PolicyDeniedError(
        `Rejected unsigned legacy handoff package '${verification.packageId}': cryptographic Ed25519 signature required`,
      );
    }

    const root = path.resolve(input.packageDir);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "manifest.json"), "utf8"),
    ) as HandoffPackageManifest;

    // Replay protection
    if (
      (input.rejectReplay ?? true) &&
      this.signingKeyManager?.hasImportedPackage(manifest.packageId)
    ) {
      this.recordAudit("handoff.package.import", actor.actorId, {
        packageId: manifest.packageId,
        sourceOrigin: input.sourceOrigin,
        accepted: false,
        reason: "Handoff package replay detected (packageId already imported)",
      });
      throw new PolicyDeniedError(
        `Handoff package replay denied: package '${manifest.packageId}' was already imported`,
      );
    }

    // Validate project reference if requested
    if (input.requireProjectMatch && manifest.projectId) {
      const existingProj = this.projectRegistry.getProjectById(manifest.projectId);
      if (!existingProj) {
        throw new HandoffError(
          `Handoff package references unknown projectId '${manifest.projectId}'`,
        );
      }
    }

    // Scan combined content for prompt injection and secrets (even cryptographically signed packages are untrusted data!)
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
          contextSummary: `[UNTRUSTED_IMPORT origin=${redactText(input.sourceOrigin)} trust=${verification.trustStatus} package=${manifest.packageId}] ${redactText(parsedWo.order.contextSummary ?? "")}`,
          riskLevel: parsedWo.order.riskLevel ?? "MEDIUM",
        });
        importedOrderId = created.orderId;
      }
    }

    this.signingKeyManager?.markPackageImported(manifest.packageId);

    this.recordAudit("handoff.package.import", actor.actorId, {
      packageId: manifest.packageId,
      sourceOrigin: input.sourceOrigin,
      accepted: true,
      trustStatus: verification.trustStatus,
      signatureVerified: verification.signatureValid,
      keyId: verification.keyId,
      redactionsApplied,
      injectionRiskLevel: maxSeverity,
      importedOrderId,
    });

    return {
      imported: true,
      trustStatus: verification.trustStatus,
      signatureVerified: verification.signatureValid,
      signerActorId: verification.signerActorId,
      keyId: verification.keyId,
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
