import { ValidationError, WorkError } from "../../kernel/errors.js";
import type {
  ContextBundle,
  ContextSectionTrace,
  MemoryEntryRecord,
  WorkItemRecord,
  WorkTaskRecord,
} from "../../kernel/work-types.js";
import type { IWorkRepository } from "../../storage/index.js";
import type { IMemoryStore } from "../memory-store/index.js";
import type { IProjectRegistry } from "../project-registry/index.js";
import { isSensitiveFilePath, redactText } from "../security/index.js";
import { type IContextSelectionStrategy, RelevancePriorityRecencyStrategy } from "./strategy.js";

export const DEFAULT_CONTEXT_MAX_CHARS = 12_000;
export const MIN_CONTEXT_MAX_CHARS = 512;

export interface BuildContextInput {
  projectId: string;
  workId?: string;
  taskId?: string;
  query?: string;
  maxChars?: number;
  securityConstraints?: string[];
  maxMemories?: number;
}

export interface IContextBridge {
  buildContext(input: BuildContextInput): ContextBundle;
  buildContextWithKnowledge?(
    input: BuildContextInput,
  ): Promise<ContextBundle & { semanticReferences: ContextualKnowledgeSnippet[] }>;
}

export interface ContextualKnowledgeSnippet {
  id: string;
  title: string;
  summary: string;
  sourceUrl: string;
  accessMode: string;
  matchReasons: string[];
}

export interface ContextBridgeOptions {
  projectRegistry: IProjectRegistry;
  workRepository: IWorkRepository;
  memoryStore: IMemoryStore;
  selectionStrategy?: IContextSelectionStrategy;
  knowledgeRetriever?: (input: {
    projectId: string;
    query: string;
    limit: number;
  }) => Promise<ContextualKnowledgeSnippet[]>;
}

function truncateToLimit(text: string, limit: number): { text: string; truncated: boolean } {
  if (limit <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const suffix = "\n...[TRUNCATED]";
  if (limit <= suffix.length) {
    return { text: text.slice(0, limit), truncated: true };
  }
  return {
    text: `${text.slice(0, limit - suffix.length)}${suffix}`,
    truncated: true,
  };
}

function referencesSensitiveFile(sourceRef: string): boolean {
  const cleaned = sourceRef.replace(/^file:/i, "").trim();
  if (!cleaned) {
    return false;
  }
  // Check basename/path segments against WorkspaceGuard's sensitive file rules
  return isSensitiveFilePath(cleaned);
}

export class ContextBridge implements IContextBridge {
  private readonly projectRegistry: IProjectRegistry;
  private readonly workRepository: IWorkRepository;
  private readonly memoryStore: IMemoryStore;
  private readonly selectionStrategy: IContextSelectionStrategy;
  private knowledgeRetriever?: ContextBridgeOptions["knowledgeRetriever"];

  constructor(options: ContextBridgeOptions) {
    this.projectRegistry = options.projectRegistry;
    this.workRepository = options.workRepository;
    this.memoryStore = options.memoryStore;
    this.selectionStrategy = options.selectionStrategy ?? new RelevancePriorityRecencyStrategy();
    this.knowledgeRetriever = options.knowledgeRetriever;
  }

  public setKnowledgeRetriever(
    retriever: NonNullable<ContextBridgeOptions["knowledgeRetriever"]>,
  ): void {
    this.knowledgeRetriever = retriever;
  }

  /**
   * Builds the standard project-scoped ContextBundle and optionally augments it with
   * semantically retrieved Knowledge Library references (within maxChars budget),
   * keeping a single ContextBridge authority and full Context Inspector traceability.
   */
  public async buildContextWithKnowledge(
    input: BuildContextInput,
  ): Promise<ContextBundle & { semanticReferences: ContextualKnowledgeSnippet[] }> {
    const base = this.buildContext(input);
    const query = (input.query ?? base.workSummary ?? "").trim();
    if (!this.knowledgeRetriever || !query) {
      return { ...base, semanticReferences: [] };
    }

    const rawRefs = await this.knowledgeRetriever({
      projectId: input.projectId,
      query,
      limit: 5,
    });
    // Filter out any snippet referencing sensitive local files before injecting into context
    const refs = rawRefs.filter((r) => !referencesSensitiveFile(r.sourceUrl));
    if (refs.length === 0) {
      return { ...base, semanticReferences: [] };
    }

    const remaining = Math.max(0, base.maxChars - base.systemInstruction.length - 4);
    if (remaining < 120) {
      return { ...base, semanticReferences: refs };
    }

    const lines = refs.map(
      (r) =>
        `- [${r.accessMode}] ${redactText(r.title)} (${r.sourceUrl}) — ${redactText(r.summary).slice(0, 180)} [${r.matchReasons.join("; ")}]`,
    );
    const block = truncateToLimit(`## Relevant Knowledge Library\n${lines.join("\n")}`, remaining);
    const mergedInstruction = redactText(`${base.systemInstruction}\n\n${block.text}`);
    return {
      ...base,
      systemInstruction: mergedInstruction,
      estimatedChars: mergedInstruction.length,
      includedSections: [
        ...base.includedSections,
        {
          name: "semantic_knowledge",
          includedChars: block.text.length,
          truncated: block.truncated,
          itemCount: refs.length,
        },
      ],
      semanticReferences: refs,
    };
  }

  public buildContext(input: BuildContextInput): ContextBundle {
    const maxChars = input.maxChars ?? DEFAULT_CONTEXT_MAX_CHARS;
    if (!Number.isInteger(maxChars) || maxChars < MIN_CONTEXT_MAX_CHARS) {
      throw new ValidationError(`Context maxChars must be an integer >= ${MIN_CONTEXT_MAX_CHARS}`, {
        details: { maxChars },
      });
    }

    const project = this.projectRegistry.getProjectOrThrow(input.projectId);

    let work: WorkItemRecord | null = null;
    let allTasks: WorkTaskRecord[] = [];
    let currentTask: WorkTaskRecord | null = null;

    if (input.workId) {
      work = this.workRepository.findWorkById(input.workId);
      if (!work) {
        throw new WorkError(`Work item '${input.workId}' not found`, {
          details: { workId: input.workId },
        });
      }
      if (work.projectId !== project.id) {
        throw new WorkError(
          `Cross-project context violation: work '${work.id}' belongs to project '${work.projectId}', not '${project.id}'`,
          {
            details: {
              requestedProjectId: project.id,
              workProjectId: work.projectId,
              workId: work.id,
            },
          },
        );
      }
      allTasks = this.workRepository.listTasksByWork(work.id);

      if (input.taskId) {
        currentTask = allTasks.find((t) => t.id === input.taskId) ?? null;
        if (!currentTask) {
          throw new WorkError(`Work task '${input.taskId}' does not belong to work '${work.id}'`, {
            details: { workId: work.id, taskId: input.taskId },
          });
        }
      }
    }

    const securityConstraints = [
      `Authorized project workspace: ${project.rootPath}`,
      "Never access, read, or write files outside the authorized project workspace.",
      "Never access sensitive files (.env, private keys, certificates, credentials, synapse.db).",
      "All concrete operations must pass through PolicyEngine, WorkspaceGuard, and Audit.",
      "Distinguish OBSERVED evidence from INFERRED hypotheses; never fabricate unverified results.",
      ...(input.securityConstraints ?? []).map((c) => redactText(c)),
    ];

    const projectSummaryRaw = redactText(
      [
        `Project: ${project.name} (id=${project.id}, status=${project.status})`,
        `Workspace: ${project.rootPath}`,
        ...(project.description ? [`Description: ${project.description}`] : []),
        ...(project.metadata.stack?.length ? [`Stack: ${project.metadata.stack.join(", ")}`] : []),
        ...(project.metadata.defaultBranch
          ? [`Default Branch: ${project.metadata.defaultBranch}`]
          : []),
      ].join("\n"),
    );

    const workSummaryRaw = work
      ? redactText(
          [
            `Work: ${work.title} (id=${work.id}, status=${work.status}, priority=${work.priority})`,
            `Objective: ${work.objective}`,
            ...(work.description ? [`Description: ${work.description}`] : []),
            `Progress: ${allTasks.filter((t) => t.status === "COMPLETED").length}/${allTasks.length} tasks completed`,
          ].join("\n"),
        )
      : null;

    const taskSummaryRaw = currentTask
      ? redactText(
          [
            `Current Task: [${currentTask.planTaskKey}] ${currentTask.title} (status=${currentTask.status}, attempts=${currentTask.executionAttempts})`,
            `Description: ${currentTask.description}`,
            ...(currentTask.dependencies.length > 0
              ? [`Dependencies: ${currentTask.dependencies.join(", ")}`]
              : []),
            `Requires Approval: ${currentTask.requiresApproval ? "yes" : "no"} | Side Effects: ${currentTask.hasSideEffects ? "yes" : "no"}`,
          ].join("\n"),
        )
      : null;

    // Order completed tasks: direct dependencies of currentTask first, then most recently completed
    const depSet = new Set(currentTask?.dependencies ?? []);
    const completedTasks = allTasks
      .filter((t) => t.status === "COMPLETED" && t.result !== null)
      .sort((a, b) => {
        const aIsDep = depSet.has(a.planTaskKey) ? 1 : 0;
        const bIsDep = depSet.has(b.planTaskKey) ? 1 : 0;
        if (bIsDep !== aIsDep) {
          return bIsDep - aIsDep;
        }
        return (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt);
      });

    // Fetch strictly project-scoped active memories and record security exclusions transparently
    const allProjectMemories = this.memoryStore.listByProject(project.id, {
      includeInvalidated: false,
      limit: input.maxMemories ?? 100,
    });
    const excludedItems: NonNullable<ContextBundle["excludedItems"]> = [];
    const candidateMemories: MemoryEntryRecord[] = [];

    for (const mem of allProjectMemories) {
      if (mem.projectId !== project.id) {
        excludedItems.push({
          id: mem.id,
          category: mem.category,
          title: redactText(mem.title),
          reason: "cross_project",
          detail: "Excluded by project isolation guard",
        });
        continue;
      }
      if (referencesSensitiveFile(mem.sourceRef)) {
        excludedItems.push({
          id: mem.id,
          category: mem.category,
          title: redactText(mem.title),
          reason: "sensitive_source_ref",
          detail: `Excluded because sourceRef matches WorkspaceGuard sensitive file rules (${redactText(mem.sourceRef)})`,
        });
        continue;
      }
      candidateMemories.push(mem);
    }

    const queryText = [
      input.query ?? "",
      work?.objective ?? "",
      currentTask?.title ?? "",
      currentTask?.description ?? "",
    ]
      .filter(Boolean)
      .join(" ");

    const rankedMemories = this.selectionStrategy.rankMemories(candidateMemories, {
      projectId: project.id,
      workId: work?.id,
      queryText,
    });

    // Assemble bounded sections strictly within maxChars
    const includedSections: ContextSectionTrace[] = [];
    const truncatedSections: string[] = [];
    const blocks: string[] = [];
    let remaining = maxChars;

    const appendSection = (
      name: string,
      heading: string,
      body: string,
      itemCount: number,
    ): void => {
      if (body.length === 0) {
        return;
      }
      const formatted = `## ${heading}\n${body}`;
      const separatorLen = blocks.length > 0 ? 2 : 0;
      if (remaining <= separatorLen + heading.length + 6) {
        truncatedSections.push(name);
        return;
      }
      const allowed = remaining - separatorLen;
      const clipped = truncateToLimit(formatted, allowed);
      blocks.push(clipped.text);
      remaining -= clipped.text.length + separatorLen;
      includedSections.push({
        name,
        includedChars: clipped.text.length,
        truncated: clipped.truncated,
        itemCount,
      });
      if (clipped.truncated) {
        truncatedSections.push(name);
      }
    };

    // 1. Security constraints (highest priority, always first)
    appendSection(
      "security_constraints",
      "Security & Governance Constraints",
      securityConstraints.map((c) => `- ${c}`).join("\n"),
      securityConstraints.length,
    );

    // 2. Project identity
    appendSection("project", "Project Identity", projectSummaryRaw, 1);

    // 3. Active work & objective
    if (workSummaryRaw) {
      appendSection("active_work", "Active Work", workSummaryRaw, 1);
    }

    // 4. Current task
    if (taskSummaryRaw) {
      appendSection("current_task", "Current Task", taskSummaryRaw, 1);
    }

    // 5. Previous task results (fit as many as budget permits)
    const includedPrevResults: ContextBundle["previousTaskResults"] = [];
    if (completedTasks.length > 0) {
      const prevLines: string[] = [];
      let prevTruncated = false;
      const prevHeading = "## Previous Task Results\n";
      const separatorLen = blocks.length > 0 ? 2 : 0;
      let prevBudget = Math.max(0, remaining - separatorLen - prevHeading.length);

      for (const task of completedTasks) {
        const summary = redactText(task.result?.summary ?? "");
        const line = `- [${task.planTaskKey}] ${redactText(task.title)}: ${summary}`;
        const needed = line.length + (prevLines.length > 0 ? 1 : 0);
        if (needed <= prevBudget) {
          prevLines.push(line);
          prevBudget -= needed;
          includedPrevResults.push({
            taskId: task.id,
            key: task.planTaskKey,
            title: redactText(task.title),
            summary,
          });
        } else {
          prevTruncated = true;
          break;
        }
      }

      if (prevLines.length > 0) {
        const block = `${prevHeading}${prevLines.join("\n")}`;
        blocks.push(block);
        remaining -= block.length + separatorLen;
        includedSections.push({
          name: "previous_task_results",
          includedChars: block.length,
          truncated: prevTruncated,
          itemCount: prevLines.length,
        });
      }
      if (prevTruncated) {
        truncatedSections.push("previous_task_results");
      }
    }

    // 6. Ranked project memories (fit highest-priority/most-relevant entries within remaining budget)
    const includedMemories: MemoryEntryRecord[] = [];
    const selectionReasons: NonNullable<ContextBundle["selectionReasons"]> = [];
    if (rankedMemories.length > 0) {
      const memLines: string[] = [];
      let memTruncated = false;
      const memHeading = "## Relevant Project Memory\n";
      const separatorLen = blocks.length > 0 ? 2 : 0;
      let memBudget = Math.max(0, remaining - separatorLen - memHeading.length);

      for (let i = 0; i < rankedMemories.length; i += 1) {
        const ranked = rankedMemories[i];
        if (!ranked) {
          continue;
        }
        const { entry, score, reasons } = ranked;
        const safeTitle = redactText(entry.title);
        const safeContent = redactText(entry.content);
        const safeSource = redactText(entry.sourceRef);
        const line = `- [${entry.category} | ${entry.origin} | src=${safeSource}] ${safeTitle}: ${safeContent}`;
        const needed = line.length + (memLines.length > 0 ? 1 : 0);

        if (needed <= memBudget) {
          memLines.push(line);
          memBudget -= needed;
          includedMemories.push(entry);
          selectionReasons.push({
            memoryId: entry.id,
            category: entry.category,
            origin: entry.origin,
            title: safeTitle,
            score,
            reasons,
          });
        } else if (memBudget > 80) {
          const clippedLine = truncateToLimit(line, memBudget - (memLines.length > 0 ? 1 : 0));
          memLines.push(clippedLine.text);
          memBudget = 0;
          includedMemories.push(entry);
          selectionReasons.push({
            memoryId: entry.id,
            category: entry.category,
            origin: entry.origin,
            title: safeTitle,
            score,
            reasons: [...reasons, "partially_truncated"],
          });
          memTruncated = true;
          for (let j = i + 1; j < rankedMemories.length; j += 1) {
            const skipped = rankedMemories[j]?.entry;
            if (skipped) {
              excludedItems.push({
                id: skipped.id,
                category: skipped.category,
                title: redactText(skipped.title),
                reason: "budget_exceeded",
                detail: `Excluded because remaining character budget reached 0/${maxChars}`,
              });
            }
          }
          break;
        } else {
          memTruncated = true;
          for (let j = i; j < rankedMemories.length; j += 1) {
            const skipped = rankedMemories[j]?.entry;
            if (skipped) {
              excludedItems.push({
                id: skipped.id,
                category: skipped.category,
                title: redactText(skipped.title),
                reason: "budget_exceeded",
                detail: `Excluded because remaining character budget reached ${memBudget}/${maxChars}`,
              });
            }
          }
          break;
        }
      }

      if (memLines.length > 0) {
        const block = `${memHeading}${memLines.join("\n")}`;
        blocks.push(block);
        remaining -= block.length + separatorLen;
        includedSections.push({
          name: "relevant_memories",
          includedChars: block.length,
          truncated: memTruncated,
          itemCount: memLines.length,
        });
      }
      if (memTruncated) {
        truncatedSections.push("relevant_memories");
      }
    }

    // Final defensive redaction pass over assembled systemInstruction
    const assembled = redactText(blocks.join("\n\n"));
    const finalInstruction =
      assembled.length <= maxChars ? assembled : truncateToLimit(assembled, maxChars).text;

    return {
      projectId: project.id,
      workId: work?.id ?? null,
      taskId: currentTask?.id ?? null,
      systemInstruction: finalInstruction,
      projectSummary: projectSummaryRaw,
      workSummary: workSummaryRaw,
      taskSummary: taskSummaryRaw,
      relevantMemories: includedMemories,
      previousTaskResults: includedPrevResults,
      securityConstraints,
      estimatedChars: finalInstruction.length,
      maxChars,
      includedSections,
      truncatedSections: [...new Set(truncatedSections)],
      selectionReasons,
      excludedItems,
      builtAt: new Date().toISOString(),
    };
  }
}
