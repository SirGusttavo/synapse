import crypto from "node:crypto";
import { MemoryError, ValidationError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type { MemoryCategory, MemoryEntryRecord, MemoryOrigin } from "../../kernel/work-types.js";
import type { IMemoryRepository } from "../../storage/index.js";
import { redactText, redactValue } from "../security/index.js";
import {
  type CreateMemoryInput,
  CreateMemoryInputSchema,
  type UpdateMemoryInput,
  UpdateMemoryInputSchema,
} from "./schemas.js";

export interface MemorySearchOptions {
  category?: MemoryCategory;
  categories?: MemoryCategory[];
  origin?: MemoryOrigin;
  workId?: string;
  includeInvalidated?: boolean;
  searchText?: string;
  limit?: number;
}

export interface IMemoryStore {
  record(input: CreateMemoryInput): MemoryEntryRecord;
  getById(projectId: string, memoryId: string): MemoryEntryRecord | null;
  update(projectId: string, memoryId: string, patch: UpdateMemoryInput): MemoryEntryRecord;
  invalidate(projectId: string, memoryId: string, reason: string): MemoryEntryRecord;
  listByProject(projectId: string, options?: MemorySearchOptions): MemoryEntryRecord[];
  exportMarkdownSummary(projectId: string, maxEntries?: number): string;
  exportJsonSummary(projectId: string, options?: MemorySearchOptions): string;
}

export interface MemoryStoreOptions {
  repository: IMemoryRepository;
  eventBus?: SynapseEventBus;
}

function sanitizeMetadataObject(value: Record<string, unknown>): Record<string, unknown> {
  return redactValue(value) as Record<string, unknown>;
}

export class MemoryStore implements IMemoryStore {
  private readonly repository: IMemoryRepository;
  private readonly eventBus?: SynapseEventBus;

  constructor(options: MemoryStoreOptions) {
    this.repository = options.repository;
    this.eventBus = options.eventBus;
  }

  public record(input: CreateMemoryInput): MemoryEntryRecord {
    const parsed = CreateMemoryInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError("Invalid memory entry input", {
        details: { issues: parsed.error.issues },
      });
    }

    const now = new Date().toISOString();
    const entry: MemoryEntryRecord = {
      id: parsed.data.id ?? crypto.randomUUID(),
      projectId: parsed.data.projectId,
      workId: parsed.data.workId ?? null,
      category: parsed.data.category,
      title: redactText(parsed.data.title),
      content: redactText(parsed.data.content),
      origin: parsed.data.origin,
      sourceRef: redactText(parsed.data.sourceRef),
      status: "ACTIVE",
      invalidatedReason: null,
      metadata: sanitizeMetadataObject(parsed.data.metadata),
      createdAt: now,
      updatedAt: now,
      invalidatedAt: null,
    };

    this.repository.create(entry);
    this.eventBus?.emit("memory:updated", entry);
    return entry;
  }

  public getById(projectId: string, memoryId: string): MemoryEntryRecord | null {
    const found = this.repository.findById(memoryId);
    if (!found) {
      return null;
    }
    // Strict project isolation: never leak a memory belonging to another project
    if (found.projectId !== projectId) {
      return null;
    }
    return found;
  }

  public update(projectId: string, memoryId: string, patch: UpdateMemoryInput): MemoryEntryRecord {
    const parsed = UpdateMemoryInputSchema.safeParse(patch);
    if (!parsed.success) {
      throw new ValidationError("Invalid memory update input", {
        details: { memoryId, issues: parsed.error.issues },
      });
    }

    const existing = this.repository.findById(memoryId);
    if (!existing || existing.projectId !== projectId) {
      throw new MemoryError(`Memory entry '${memoryId}' not found in project '${projectId}'`, {
        details: { projectId, memoryId },
      });
    }

    if (existing.status === "INVALIDATED") {
      throw new MemoryError(`Cannot update invalidated memory entry '${memoryId}'`, {
        details: { projectId, memoryId },
      });
    }

    const updated: MemoryEntryRecord = {
      ...existing,
      category: parsed.data.category ?? existing.category,
      title: parsed.data.title !== undefined ? redactText(parsed.data.title) : existing.title,
      content:
        parsed.data.content !== undefined ? redactText(parsed.data.content) : existing.content,
      origin: parsed.data.origin ?? existing.origin,
      sourceRef:
        parsed.data.sourceRef !== undefined
          ? redactText(parsed.data.sourceRef)
          : existing.sourceRef,
      metadata:
        parsed.data.metadata !== undefined
          ? sanitizeMetadataObject({ ...existing.metadata, ...parsed.data.metadata })
          : existing.metadata,
      updatedAt: new Date().toISOString(),
    };

    this.repository.update(updated);
    this.eventBus?.emit("memory:updated", updated);
    return updated;
  }

  public invalidate(projectId: string, memoryId: string, reason: string): MemoryEntryRecord {
    const cleanReason = redactText(reason.trim());
    if (cleanReason.length === 0) {
      throw new ValidationError("Invalidation reason must not be empty", {
        details: { projectId, memoryId },
      });
    }

    const existing = this.repository.findById(memoryId);
    if (!existing || existing.projectId !== projectId) {
      throw new MemoryError(`Memory entry '${memoryId}' not found in project '${projectId}'`, {
        details: { projectId, memoryId },
      });
    }

    if (existing.status === "INVALIDATED") {
      return existing;
    }

    const now = new Date().toISOString();
    const invalidated: MemoryEntryRecord = {
      ...existing,
      status: "INVALIDATED",
      invalidatedReason: cleanReason,
      invalidatedAt: now,
      updatedAt: now,
    };

    this.repository.update(invalidated);
    this.eventBus?.emit("memory:updated", invalidated);
    return invalidated;
  }

  public listByProject(projectId: string, options: MemorySearchOptions = {}): MemoryEntryRecord[] {
    if (!projectId || projectId.trim().length === 0) {
      throw new ValidationError("projectId is required to query MemoryStore");
    }
    return this.repository.query({
      projectId,
      category: options.category,
      categories: options.categories,
      origin: options.origin,
      workId: options.workId,
      includeInvalidated: options.includeInvalidated ?? false,
      searchText: options.searchText,
      limit: options.limit ?? 50,
    });
  }

  public exportMarkdownSummary(projectId: string, maxEntries = 50): string {
    const entries = this.listByProject(projectId, { limit: maxEntries, includeInvalidated: false });
    if (entries.length === 0) {
      return `# Project Memory (${projectId})\n\n_No active memory entries recorded._\n`;
    }

    const grouped = new Map<MemoryCategory, MemoryEntryRecord[]>();
    for (const entry of entries) {
      const list = grouped.get(entry.category) ?? [];
      list.push(entry);
      grouped.set(entry.category, list);
    }

    const lines: string[] = [`# Project Memory (${projectId})`, ""];
    for (const [category, items] of grouped.entries()) {
      lines.push(`## ${category}`, "");
      for (const item of items) {
        lines.push(
          `### ${item.title} [${item.origin}]`,
          `- Source: \`${item.sourceRef}\``,
          `- Updated: ${item.updatedAt}`,
          ...(item.workId ? [`- Work: \`${item.workId}\``] : []),
          "",
          item.content,
          "",
        );
      }
    }

    return redactText(lines.join("\n"));
  }

  public exportJsonSummary(projectId: string, options: MemorySearchOptions = {}): string {
    const entries = this.listByProject(projectId, options);
    return redactText(
      JSON.stringify(
        {
          projectId,
          exportedAt: new Date().toISOString(),
          count: entries.length,
          entries,
        },
        null,
        2,
      ),
    );
  }
}
