import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ObsidianBridgeError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  ObsidianBridgeConfig,
  ObsidianExportResult,
  ObsidianImportedNote,
  ObsidianImportResult,
  ObsidianNoteRecord,
} from "../../kernel/stage6-types.js";
import type { AuditService } from "../audit/index.js";
import type { ActorRegistry, HandoffLedgerService } from "../handoff-ledger/index.js";
import type { KnowledgePipeline } from "../knowledge-pipeline/index.js";
import type { ProjectRegistry } from "../project-registry/index.js";
import {
  isPathWithinWorkspace,
  isSensitiveFilePath,
  redactText,
  scanForPromptInjection,
} from "../security/index.js";

const MAX_IMPORT_NOTE_BYTES = 262_144;

export interface ObsidianExportInput {
  config: ObsidianBridgeConfig;
  actorId: string;
  sourceCommit?: string | null;
  decisions?: Array<{ id: string; title: string; body: string }>;
  researchSummaries?: Array<{ id: string; title: string; body: string }>;
  reports?: Array<{ id: string; title: string; body: string }>;
}

export interface ObsidianImportInput {
  config: ObsidianBridgeConfig;
  actorId: string;
  projectId?: string | null;
}

export interface ObsidianBridgeServiceOptions {
  workspaceDir: string;
  actorRegistry: ActorRegistry;
  handoffLedger: HandoffLedgerService;
  projectRegistry: ProjectRegistry;
  knowledgePipeline: KnowledgePipeline;
  auditService?: AuditService;
  eventBus?: SynapseEventBus;
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function sanitizeSlug(raw: string): string {
  const clean = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return clean || "note";
}

function parseFrontmatter(raw: string): {
  meta: Record<string, string>;
  body: string;
} | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return null;
  }
  const header = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);
  const meta: Record<string, string> = {};
  for (const line of header.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    meta[key] = val;
  }
  return { meta, body };
}

function renderManagedNote(params: {
  synapseId: string;
  sourceCommit: string | null;
  body: string;
  exportedAt: string;
}): { fullContent: string; bodySha256: string } {
  const cleanBody = `${redactText(params.body).replace(/\r\n/g, "\n").trimEnd()}\n`;
  const bodySha256 = sha256Text(cleanBody);
  const frontmatter = [
    "---",
    "managed_by: synapse",
    `synapse_id: "${params.synapseId}"`,
    `source_commit: "${params.sourceCommit ?? "unknown"}"`,
    `content_sha256: "${bodySha256}"`,
    `updated_at: "${params.exportedAt}"`,
    "---",
    "",
  ].join("\n");
  return {
    fullContent: `${frontmatter}${cleanBody}`,
    bodySha256,
  };
}

function atomicWriteUtf8(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    throw error;
  }
}

/**
 * Configurable Obsidian Bridge adapter.
 * Exports redacted YAML-frontmatter Markdown into `<vault>/<targetFolder>/` with
 * idempotent re-export, conflict detection, and zero overwriting of personal/edited notes.
 * Reverse import is strictly opt-in and restricted to `#synapse-input` notes validated
 * through Redactor and PromptInjectionGuard.
 */
export class ObsidianBridgeService {
  private readonly workspaceDir: string;
  private readonly actorRegistry: ActorRegistry;
  private readonly handoffLedger: HandoffLedgerService;
  private readonly projectRegistry: ProjectRegistry;
  private readonly knowledgePipeline: KnowledgePipeline;
  private readonly auditService?: AuditService;
  private readonly eventBus?: SynapseEventBus;

  constructor(options: ObsidianBridgeServiceOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.actorRegistry = options.actorRegistry;
    this.handoffLedger = options.handoffLedger;
    this.projectRegistry = options.projectRegistry;
    this.knowledgePipeline = options.knowledgePipeline;
    this.auditService = options.auditService;
    this.eventBus = options.eventBus;
  }

  private assertValidVaultPath(vaultPath: string): string {
    const trimmed = vaultPath.trim();
    if (!trimmed) {
      throw new ValidationError("Obsidian vaultPath must be explicitly configured by the user");
    }
    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new ObsidianBridgeError(
        `Configured Obsidian vault directory does not exist: '${resolved}'`,
      );
    }
    return resolved;
  }

  public exportToVault(input: ObsidianExportInput): ObsidianExportResult {
    const actor = this.actorRegistry.assertAuthorized({
      actorId: input.actorId,
      requiredScope: "obsidian:export",
      requiredCapability: "obsidian.bridge.export",
    });

    const vaultRoot = this.assertValidVaultPath(input.config.vaultPath);
    const folderName = sanitizeSlug(input.config.targetFolder ?? "SYNAPSE");
    const targetRoot = path.join(vaultRoot, folderName);
    if (!isPathWithinWorkspace(vaultRoot, targetRoot)) {
      throw new PolicyDeniedError("Obsidian targetFolder escapes configured vault root");
    }

    const subdirs = [
      "Architecture",
      "Decisions",
      "Sessions",
      "Work Orders",
      "Research",
      "Reports",
      "Knowledge",
    ];
    for (const sub of subdirs) {
      fs.mkdirSync(path.join(targetRoot, sub), { recursive: true });
    }

    const exportedAt = new Date().toISOString();
    const projects = this.projectRegistry.listProjects();
    const orders = this.handoffLedger.listWorkOrders({ limit: 50 });
    const knowledgeItems = this.knowledgePipeline.listItems({ limit: 50 });

    const plannedNotes: Array<{ relativePath: string; synapseId: string; body: string }> = [];

    // 1. Dashboard.md
    plannedNotes.push({
      relativePath: "Dashboard.md",
      synapseId: "synapse:dashboard",
      body: [
        "# SYNAPSE Knowledge Dashboard",
        "",
        `- **Registered Projects:** ${projects.length}`,
        `- **Recorded WorkOrders:** ${orders.length}`,
        `- **Knowledge Items:** ${knowledgeItems.length}`,
        "",
        "## Sections",
        "- [[Project State]]",
        "- `Architecture/` — Layered module & migration map",
        "- `Decisions/` — Architecture Decision Records",
        "- `Sessions/` — Session handoff snapshots",
        "- `Work Orders/` — Multi-agent ledger orders",
        "- `Research/`, `Reports/`, `Knowledge/` — Curated outputs",
      ].join("\n"),
    });

    // 2. Project State.md
    const stateDocPath = path.join(this.workspaceDir, "docs", "continuity", "PROJECT_STATE.md");
    const projectStateBody = fs.existsSync(stateDocPath)
      ? fs.readFileSync(stateDocPath, "utf8")
      : [
          "# SYNAPSE Project State",
          "",
          ...projects.map((p) => `- **${p.name}** (${p.status})`),
        ].join("\n");
    plannedNotes.push({
      relativePath: "Project State.md",
      synapseId: "synapse:project-state",
      body: projectStateBody,
    });

    // 3. Architecture/ARCHITECTURE_MAP.md
    const archDocPath = path.join(this.workspaceDir, "docs", "continuity", "ARCHITECTURE_MAP.md");
    if (fs.existsSync(archDocPath)) {
      plannedNotes.push({
        relativePath: "Architecture/ARCHITECTURE_MAP.md",
        synapseId: "synapse:architecture-map",
        body: fs.readFileSync(archDocPath, "utf8"),
      });
    }

    // 4. Sessions/SESSION_HANDOFF.md
    const handoffDocPath = path.join(this.workspaceDir, "docs", "continuity", "SESSION_HANDOFF.md");
    if (fs.existsSync(handoffDocPath)) {
      plannedNotes.push({
        relativePath: "Sessions/SESSION_HANDOFF.md",
        synapseId: "synapse:session-handoff",
        body: fs.readFileSync(handoffDocPath, "utf8"),
      });
    }

    // 5. Decisions (from explicit input or docs/adr/)
    if (input.decisions && input.decisions.length > 0) {
      for (const dec of input.decisions) {
        plannedNotes.push({
          relativePath: `Decisions/${sanitizeSlug(dec.id)}.md`,
          synapseId: `synapse:decision:${dec.id}`,
          body: `# ${dec.title}\n\n${dec.body}`,
        });
      }
    } else {
      const adrDir = path.join(this.workspaceDir, "docs", "adr");
      if (fs.existsSync(adrDir)) {
        for (const entry of fs.readdirSync(adrDir)) {
          if (!entry.endsWith(".md")) continue;
          const content = fs.readFileSync(path.join(adrDir, entry), "utf8");
          plannedNotes.push({
            relativePath: `Decisions/${entry}`,
            synapseId: `synapse:adr:${entry}`,
            body: content,
          });
        }
      }
    }

    // 6. Work Orders
    for (const order of orders) {
      plannedNotes.push({
        relativePath: `Work Orders/${sanitizeSlug(order.orderId)}.md`,
        synapseId: `synapse:workorder:${order.orderId}`,
        body: [
          `# WorkOrder ${order.orderId}`,
          "",
          `- **Status:** ${order.status}`,
          `- **Risk Level:** ${order.riskLevel}`,
          `- **Created By:** ${order.createdBy}`,
          `- **Assigned To:** ${order.assignedTo ?? "unassigned"}`,
          `- **Review Cycles:** ${order.reviewCycleCount}/${order.maxReviewCycles}`,
          "",
          "## Objective",
          order.objective,
          "",
          "## Acceptance Criteria",
          ...order.acceptanceCriteria.map((c) => `- [ ] ${c}`),
        ].join("\n"),
      });
    }

    // 7. Research, Reports & Approved Knowledge
    for (const res of input.researchSummaries ?? []) {
      plannedNotes.push({
        relativePath: `Research/${sanitizeSlug(res.id)}.md`,
        synapseId: `synapse:research:${res.id}`,
        body: `# ${res.title}\n\n${res.body}`,
      });
    }
    for (const rep of input.reports ?? []) {
      plannedNotes.push({
        relativePath: `Reports/${sanitizeSlug(rep.id)}.md`,
        synapseId: `synapse:report:${rep.id}`,
        body: `# ${rep.title}\n\n${rep.body}`,
      });
    }
    for (const item of knowledgeItems) {
      plannedNotes.push({
        relativePath: `Knowledge/${sanitizeSlug(item.id)}.md`,
        synapseId: `synapse:knowledge:${item.id}`,
        body: [`# ${item.title}`, "", item.extraction.summary, "", item.rawTextExcerpt].join("\n"),
      });
    }

    const noteResults: ObsidianNoteRecord[] = [];
    for (const note of plannedNotes) {
      const fullPath = path.join(targetRoot, note.relativePath);
      const rendered = renderManagedNote({
        synapseId: note.synapseId,
        sourceCommit: input.sourceCommit ?? null,
        body: note.body,
        exportedAt,
      });

      if (!fs.existsSync(fullPath)) {
        atomicWriteUtf8(fullPath, rendered.fullContent);
        noteResults.push({
          relativePath: note.relativePath,
          synapseId: note.synapseId,
          action: "CREATED",
          contentSha256: rendered.bodySha256,
        });
        continue;
      }

      const existingRaw = fs.readFileSync(fullPath, "utf8");
      const parsed = parseFrontmatter(existingRaw);
      if (parsed?.meta.managed_by !== "synapse") {
        noteResults.push({
          relativePath: note.relativePath,
          synapseId: note.synapseId,
          action: "CONFLICT_SKIPPED",
          contentSha256: rendered.bodySha256,
          reason: "Existing file is NOT managed_by: synapse (protected against overwrite)",
        });
        continue;
      }

      const existingBodyHash = sha256Text(parsed.body);
      if (parsed.meta.content_sha256 && parsed.meta.content_sha256 !== existingBodyHash) {
        noteResults.push({
          relativePath: note.relativePath,
          synapseId: note.synapseId,
          action: "CONFLICT_SKIPPED",
          contentSha256: rendered.bodySha256,
          reason:
            "Managed note was manually edited in Obsidian (body SHA-256 differs from frontmatter content_sha256)",
        });
        continue;
      }

      if (existingBodyHash === rendered.bodySha256) {
        noteResults.push({
          relativePath: note.relativePath,
          synapseId: note.synapseId,
          action: "UNCHANGED",
          contentSha256: rendered.bodySha256,
        });
        continue;
      }

      atomicWriteUtf8(fullPath, rendered.fullContent);
      noteResults.push({
        relativePath: note.relativePath,
        synapseId: note.synapseId,
        action: "UPDATED",
        contentSha256: rendered.bodySha256,
      });
    }

    const result: ObsidianExportResult = {
      vaultPath: vaultRoot,
      targetRoot,
      exportedAt,
      sourceCommit: input.sourceCommit ?? null,
      notes: noteResults,
      createdCount: noteResults.filter((n) => n.action === "CREATED").length,
      updatedCount: noteResults.filter((n) => n.action === "UPDATED").length,
      unchangedCount: noteResults.filter((n) => n.action === "UNCHANGED").length,
      conflictCount: noteResults.filter((n) => n.action === "CONFLICT_SKIPPED").length,
    };

    this.eventBus?.emit("obsidian:synced", result);
    this.recordAudit("obsidian.bridge.export", actor.actorId, {
      vaultPath: vaultRoot,
      createdCount: result.createdCount,
      updatedCount: result.updatedCount,
      unchangedCount: result.unchangedCount,
      conflictCount: result.conflictCount,
    });

    return result;
  }

  /**
   * Opt-in reverse import: scans ONLY notes tagged with `#synapse-input` (never the whole vault),
   * sanitizes/redacts content, scans with PromptInjectionGuard, and ingests safe notes into
   * KnowledgePipeline with explicit untrusted origin metadata.
   */
  public importTaggedNotes(input: ObsidianImportInput): ObsidianImportResult {
    const actor = this.actorRegistry.assertAuthorized({
      actorId: input.actorId,
      requiredScope: "obsidian:import",
      requiredCapability: "obsidian.bridge.import",
    });

    if (!input.config.allowReverseImport) {
      throw new PolicyDeniedError(
        "Obsidian reverse import is opt-in only; set allowReverseImport: true explicitly to import #synapse-input notes",
      );
    }

    const vaultRoot = this.assertValidVaultPath(input.config.vaultPath);
    const requiredTag = (input.config.importTag ?? "#synapse-input").trim();
    const items: ObsidianImportedNote[] = [];
    let scannedCount = 0;
    let matchedTagCount = 0;

    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) {
          continue;
        }
        scannedCount += 1;
        const rel = path.relative(vaultRoot, full).replace(/\\/g, "/");
        if (isSensitiveFilePath(full)) continue;

        const stat = fs.statSync(full);
        if (stat.size > MAX_IMPORT_NOTE_BYTES) {
          continue;
        }

        const raw = fs.readFileSync(full, "utf8");
        const parsed = parseFrontmatter(raw);
        // Never re-import SYNAPSE's own managed exports
        if (parsed?.meta.managed_by === "synapse") {
          continue;
        }

        if (!raw.includes(requiredTag)) {
          continue;
        }
        matchedTagCount += 1;

        const title = path.basename(entry.name, ".md");
        const injection = scanForPromptInjection(raw);
        if (injection.severity === "HIGH") {
          items.push({
            relativePath: rel,
            title,
            accepted: false,
            knowledgeItemId: null,
            injectionRisk: injection.severity,
            reason: `Rejected due to HIGH prompt injection directives: ${injection.patterns.join(", ")}`,
          });
          continue;
        }

        const sanitizedContent = redactText(raw);
        const ingested = this.knowledgePipeline.ingestManualNote({
          title: `[Obsidian] ${redactText(title)}`,
          content: sanitizedContent,
          summary: `[UNTRUSTED_OBSIDIAN_INPUT path=${rel}] Imported via opt-in ${requiredTag} tag`,
          tags: ["obsidian-input", "untrusted-import"],
          sourceRef: `obsidian://${rel}`,
          metadata: { projectId: input.projectId ?? null },
        });

        items.push({
          relativePath: rel,
          title,
          accepted: true,
          knowledgeItemId: ingested.id,
          injectionRisk: injection.severity,
          reason: "Validated, redacted, and ingested into KnowledgePipeline",
        });
      }
    };

    walk(vaultRoot);

    const result: ObsidianImportResult = {
      vaultPath: vaultRoot,
      scannedCount,
      matchedTagCount,
      acceptedCount: items.filter((i) => i.accepted).length,
      rejectedCount: items.filter((i) => !i.accepted).length,
      items,
    };

    this.recordAudit("obsidian.bridge.import", actor.actorId, {
      vaultPath: vaultRoot,
      scannedCount,
      matchedTagCount,
      acceptedCount: result.acceptedCount,
      rejectedCount: result.rejectedCount,
    });

    return result;
  }

  private recordAudit(operation: string, actor: string, input: Record<string, unknown>): void {
    if (!this.auditService) {
      return;
    }
    this.auditService.record({
      taskId: `obs-${crypto.randomUUID().slice(0, 12)}`,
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
