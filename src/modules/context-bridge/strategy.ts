import type { MemoryCategory, MemoryEntryRecord, MemoryOrigin } from "../../kernel/work-types.js";

export interface MemorySelectionContext {
  projectId: string;
  workId?: string;
  queryText: string;
}

export interface ScoredMemoryEntry {
  entry: MemoryEntryRecord;
  score: number;
  reasons: string[];
}

export interface IContextSelectionStrategy {
  readonly id: string;
  rankMemories(
    candidates: readonly MemoryEntryRecord[],
    context: MemorySelectionContext,
  ): ScoredMemoryEntry[];
}

const CATEGORY_PRIORITY: Readonly<Record<MemoryCategory, number>> = {
  USER_INSTRUCTIONS: 100,
  CURRENT_STATE: 85,
  ACTIVE_WORK: 80,
  TECHNICAL_DECISIONS: 75,
  KNOWN_ISSUES: 70,
  PROJECT_OVERVIEW: 65,
  PROJECT_STRUCTURE: 60,
  COMPLETED_WORK: 40,
};

const ORIGIN_BONUS: Readonly<Record<MemoryOrigin, number>> = {
  USER_PROVIDED: 20,
  OBSERVED: 15,
  INFERRED: 0,
};

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/i)
    .filter((token) => token.length >= 3);
  return new Set(tokens);
}

/**
 * Default local deterministic context selection strategy ranking active project memories
 * by category priority, origin trustworthiness, active work affinity, keyword relevance,
 * and recency, returning explicit provenance reasons for Context Inspector.
 */
export class RelevancePriorityRecencyStrategy implements IContextSelectionStrategy {
  public readonly id = "relevance-priority-recency";

  public rankMemories(
    candidates: readonly MemoryEntryRecord[],
    context: MemorySelectionContext,
  ): ScoredMemoryEntry[] {
    const queryTokens = tokenize(context.queryText);

    const scored: ScoredMemoryEntry[] = candidates
      .filter((entry) => entry.projectId === context.projectId && entry.status === "ACTIVE")
      .map((entry) => {
        const catWeight = CATEGORY_PRIORITY[entry.category];
        const originBonus = ORIGIN_BONUS[entry.origin];
        let score = catWeight + originBonus;
        const reasons: string[] = [
          `category:${entry.category}(+${catWeight})`,
          `origin:${entry.origin}(+${originBonus})`,
        ];

        if (context.workId && entry.workId === context.workId) {
          score += 25;
          reasons.push("active_work_affinity(+25)");
        }

        if (queryTokens.size > 0) {
          const entryTokens = tokenize(`${entry.title} ${entry.content} ${entry.sourceRef}`);
          const matched: string[] = [];
          for (const token of queryTokens) {
            if (entryTokens.has(token)) {
              matched.push(token);
            }
          }
          if (matched.length > 0) {
            const keywordBonus = Math.min(40, matched.length * 8);
            score += keywordBonus;
            reasons.push(`keyword_match:${matched.slice(0, 4).join(",")}(+${keywordBonus})`);
          }
        }

        return { entry, score, reasons };
      });

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    });

    return scored;
  }
}
