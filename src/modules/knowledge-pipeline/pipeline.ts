import crypto from "node:crypto";
import { z } from "zod";
import { KnowledgeError } from "../../kernel/errors.js";
import type { SynapseEventBus } from "../../kernel/events.js";
import type {
  ContentAccessMode,
  DiscoveredItemRecord,
  KnowledgeExtraction,
  KnowledgeItemRecord,
  KnowledgeReference,
  KnowledgeRelationRecord,
  KnowledgeSearchHit,
  KnowledgeVersionRecord,
  SourceType,
} from "../../kernel/stage4-types.js";
import type { SqliteKnowledgeRepository, SqliteResearchRepository } from "../../storage/index.js";
import type { ProviderRouter } from "../agent-gateway/index.js";
import type { ResourceManager } from "../autonomy/index.js";
import { redactText } from "../security/index.js";

export const KnowledgeExtractionSchema = z
  .object({
    summary: z.string().min(1).max(3_000),
    mainSubject: z.string().min(1).max(200),
    concepts: z.array(z.string().min(1).max(120)).max(30),
    technologies: z.array(z.string().min(1).max(80)).max(30),
    examples: z.array(z.string().min(1).max(500)).max(15),
    prerequisites: z.array(z.string().min(1).max(160)).max(15),
    practicalApplications: z.array(z.string().min(1).max(300)).max(15),
    keyPoints: z.array(z.string().min(1).max(400)).max(20),
    limitations: z.array(z.string().min(1).max(400)).max(15),
    references: z
      .array(
        z.object({
          label: z.string().min(1).max(200),
          url: z.string().min(1).max(1_000),
          timecode: z.string().max(20).optional(),
        }),
      )
      .max(20),
    sourceFacts: z.array(z.string().min(1).max(500)).max(20),
    modelInterpretations: z.array(z.string().min(1).max(500)).max(20),
  })
  .strict();

/**
 * Pluggable future semantic search adapter interface (kept local-first with SQLite FTS5 today).
 */
export interface ISemanticSearchAdapter {
  readonly id: string;
  indexItem(item: KnowledgeItemRecord): Promise<void>;
  search(query: string, limit?: number): Promise<KnowledgeSearchHit[]>;
}

const KNOWN_TECHNOLOGIES = [
  "Python",
  "TypeScript",
  "JavaScript",
  "Node.js",
  "SQL",
  "SQLite",
  "PostgreSQL",
  "Docker",
  "Kubernetes",
  "AWS",
  "Rust",
  "Go",
  "Java",
  "React",
  "REST",
  "GraphQL",
  "Kafka",
  "Spark",
  "Airflow",
  "dbt",
  "PyTorch",
  "LLM",
  "Ollama",
  "MCP",
  "Git",
  "Linux",
  "PowerShell",
  "FTS5",
  "ETL",
  "ELT",
];

const PREREQUISITE_MAP: Record<string, string[]> = {
  SQL: ["Relational modeling fundamentals", "Basic set operations"],
  Python: ["Programming fundamentals", "Data structures"],
  TypeScript: ["JavaScript fundamentals", "Static typing basics"],
  "Node.js": ["JavaScript asynchronous programming", "HTTP fundamentals"],
  SQLite: ["Basic SQL queries", "ACID transactions"],
  AWS: ["Networking basics", "Cloud IAM concepts"],
  Docker: ["Linux CLI basics", "Process isolation concepts"],
  Kubernetes: ["Containers & Docker", "Distributed networking"],
  Spark: ["Python or Scala", "Distributed data partitioning"],
  Airflow: ["Python", "DAG orchestration concepts"],
  LLM: ["Prompt engineering fundamentals", "API & token economics"],
  Ollama: ["Local hardware/VRAM basics", "REST API usage"],
  ETL: ["SQL", "Data schemas & validation"],
};

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "have",
  "will",
  "about",
  "como",
  "para",
  "com",
  "uma",
  "que",
  "dos",
  "das",
  "por",
  "mais",
  "sobre",
  "using",
  "when",
  "what",
  "how",
  "are",
  "was",
  "were",
  "can",
  "not",
  "but",
  "you",
  "our",
  "their",
  "http",
  "https",
  "www",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "january",
  "february",
  "march",
  "april",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]);

function splitSentences(text: string): string[] {
  return text
    .replace(/\r/g, "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 20 && s.length <= 480);
}

function extractTechnologies(text: string): string[] {
  const found: string[] = [];
  for (const tech of KNOWN_TECHNOLOGIES) {
    const escaped = tech.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|[^a-zA-Z0-9])${escaped}(?:$|[^a-zA-Z0-9])`, "i");
    if (re.test(text)) {
      found.push(tech);
    }
  }
  return found;
}

function extractTopConcepts(title: string, text: string, technologies: string[]): string[] {
  const counts = new Map<string, number>();
  const combined = `${title} ${title} ${text.slice(0, 6_000)}`;
  const words = combined.match(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9_-]{3,}/g) ?? [];
  for (const raw of words) {
    const lower = raw.toLowerCase();
    if (STOP_WORDS.has(lower) || /^\d+$/.test(lower)) continue;
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
  }
  const topWords = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([w]) => w);

  return [...new Set([...technologies, ...topWords])].slice(0, 12);
}

export function extractStructuredKnowledge(params: {
  title: string;
  canonicalUrl: string;
  sourceType: SourceType;
  contentAccessMode: ContentAccessMode;
  text: string;
  metadata?: Record<string, unknown>;
}): KnowledgeExtraction {
  const cleanText = redactText(params.text).trim();
  const sentences = splitSentences(cleanText);
  const fullText = `${params.title}\n${cleanText}`;
  const technologies = extractTechnologies(fullText);
  const concepts = extractTopConcepts(params.title, cleanText, technologies);
  const mainSubject = technologies[0] ?? concepts[0] ?? params.title.slice(0, 80);

  const references: KnowledgeReference[] = [
    { label: params.title.slice(0, 180), url: params.canonicalUrl },
  ];
  const timecodes = params.metadata?.timecodes as
    | Array<{ timecode: string; preview: string }>
    | undefined;
  if (Array.isArray(timecodes)) {
    for (const tc of timecodes.slice(0, 5)) {
      references.push({
        label: tc.preview || `Segment ${tc.timecode}`,
        url: params.canonicalUrl,
        timecode: tc.timecode,
      });
    }
  }

  const limitations: string[] = [];
  if (params.contentAccessMode === "INACCESSIBLE") {
    limitations.push(
      String(
        params.metadata?.limitation ??
          "Source content was inaccessible; no summary was fabricated.",
      ),
    );
  } else if (params.contentAccessMode === "METADATA_ONLY") {
    limitations.push(
      String(
        params.metadata?.transcriptNote ??
          "Only public metadata/excerpt was available; full document or transcript was not accessible.",
      ),
    );
  } else if (params.contentAccessMode === "TRANSCRIPT_ANALYZED") {
    limitations.push(
      "Analysis derived from accessible transcript text; visual slides/diagrams in video frames were not processed audiovisually.",
    );
  }

  const sourceFacts =
    params.contentAccessMode === "INACCESSIBLE"
      ? [`Source '${params.title}' (${params.canonicalUrl}) could not be accessed.`]
      : sentences.length > 0
        ? sentences.slice(0, 5)
        : [`Metadata observed: ${params.title}`];

  const summary =
    params.contentAccessMode === "INACCESSIBLE"
      ? `Content inaccessible for '${params.title}'. Limitation recorded without inventing details.`
      : params.contentAccessMode === "METADATA_ONLY"
        ? `Metadata only for '${params.title}': ${sourceFacts.slice(0, 2).join(" ").slice(0, 500)}`
        : sourceFacts.slice(0, 3).join(" ").slice(0, 700);

  const examples = sentences
    .filter((s) =>
      /\b(example|exemplo|e\.g\.|for instance|such as|SELECT|CREATE|function|class)\b/i.test(s),
    )
    .slice(0, 4);

  const prerequisites = [...new Set(technologies.flatMap((t) => PREREQUISITE_MAP[t] ?? []))].slice(
    0,
    8,
  );

  const practicalApplications = technologies.length
    ? technologies
        .slice(0, 4)
        .map(
          (t) => `Apply ${t} patterns observed in '${params.title.slice(0, 60)}' to real projects.`,
        )
    : [`Review and cross-reference '${params.title.slice(0, 60)}' against active learning goals.`];

  const modelInterpretations = [
    `Deterministic extraction classified primary subject as '${mainSubject}' with ${concepts.length} concept(s).`,
    ...(prerequisites.length > 0
      ? [
          `Suggested prerequisites inferred from detected technologies: ${prerequisites.slice(0, 3).join(", ")}.`,
        ]
      : []),
  ];

  const extraction: KnowledgeExtraction = {
    summary,
    mainSubject,
    concepts,
    technologies,
    examples,
    prerequisites,
    practicalApplications,
    keyPoints: sourceFacts.slice(0, 5),
    limitations,
    references,
    sourceFacts,
    modelInterpretations,
  };

  const validated = KnowledgeExtractionSchema.safeParse(extraction);
  if (!validated.success) {
    throw new KnowledgeError("Knowledge extraction failed schema validation", {
      details: { issues: validated.error.issues },
    });
  }
  return validated.data;
}

export interface IngestResult {
  item: KnowledgeItemRecord;
  action: "created" | "updated" | "unchanged";
  relationsCreated: number;
}

export interface KnowledgePipelineOptions {
  knowledgeRepository: SqliteKnowledgeRepository;
  researchRepository: SqliteResearchRepository;
  resourceManager?: ResourceManager;
  eventBus?: SynapseEventBus;
  semanticAdapter?: ISemanticSearchAdapter;
  providerRouter?: ProviderRouter;
}

const LlmKnowledgeEnrichmentSchema = z
  .object({
    summary: z.string().min(10).max(2_500),
    keyPoints: z.array(z.string().min(3).max(350)).min(1).max(12),
    concepts: z.array(z.string().min(2).max(100)).max(20).default([]),
    practicalApplications: z.array(z.string().min(3).max(280)).max(10).default([]),
    modelInterpretations: z.array(z.string().min(3).max(400)).max(12).default([]),
  })
  .strict();

/**
 * Structured Ingestion Pipeline:
 * SOURCE -> DISCOVERY -> FETCH -> NORMALIZATION -> EXTRACTION -> ANALYSIS -> VALIDATION -> INDEXING -> KNOWLEDGE ITEM.
 * Deduplicates by canonical URL + SHA-256 content hash, tracks versions, links related concepts,
 * and indexes into SQLite FTS5.
 */
export class KnowledgePipeline {
  constructor(private readonly options: KnowledgePipelineOptions) {}

  public async ingestDiscoveredItem(discovered: DiscoveredItemRecord): Promise<IngestResult> {
    const startedMs = Date.now();
    const source = this.options.researchRepository.findSourceById(discovered.sourceId);
    const sourceType: SourceType = source?.type ?? "URL";
    const nowIso = new Date().toISOString();

    let extraction = extractStructuredKnowledge({
      title: discovered.title,
      canonicalUrl: discovered.canonicalUrl,
      sourceType,
      contentAccessMode: discovered.contentAccessMode,
      text: discovered.rawExcerpt,
      metadata: discovered.metadata,
    });

    // Optional local-LLM synthesis (never overwrites sourceFacts, never used on INACCESSIBLE items)
    if (
      this.options.providerRouter &&
      discovered.contentAccessMode !== "INACCESSIBLE" &&
      discovered.rawExcerpt.trim().length >= 80
    ) {
      const decision = await this.options.providerRouter.route("STRUCTURED_EXTRACTION");
      if (decision.strategy === "LOCAL_LLM") {
        try {
          const { data, result } = await this.options.providerRouter.invokeStructuredJson(
            {
              profile: "STRUCTURED_EXTRACTION",
              systemInstruction:
                "Extract structured knowledge as strict JSON. Never invent facts absent from the excerpt.",
              prompt: `Title: ${discovered.title}\nAccessMode: ${discovered.contentAccessMode}\nExcerpt:\n${discovered.rawExcerpt.slice(0, 3_500)}\nReturn JSON: {summary, keyPoints, concepts, practicalApplications, modelInterpretations}`,
              maxContextChars: 6_000,
            },
            LlmKnowledgeEnrichmentSchema,
          );
          const merged: KnowledgeExtraction = {
            ...extraction,
            summary: redactText(data.summary),
            keyPoints: data.keyPoints.map((k) => redactText(k)),
            concepts: [...new Set([...extraction.concepts, ...data.concepts])].slice(0, 20),
            practicalApplications:
              data.practicalApplications.length > 0
                ? data.practicalApplications.map((a) => redactText(a))
                : extraction.practicalApplications,
            modelInterpretations: [
              ...data.modelInterpretations.map((m) => redactText(m)),
              `Enriched locally by ${result.decision.providerId}/${result.decision.model}.`,
            ],
          };
          const validated = KnowledgeExtractionSchema.safeParse(merged);
          if (validated.success) {
            extraction = validated.data;
          }
        } catch {
          // Keep deterministic extraction intact on local model error/timeout
        }
      }
    }

    const candidate: KnowledgeItemRecord = {
      id: crypto.randomUUID(),
      sourceId: discovered.sourceId,
      discoveredItemId: discovered.id,
      canonicalUrl: discovered.canonicalUrl,
      title: discovered.title,
      author: discovered.author,
      sourceType,
      contentAccessMode: discovered.contentAccessMode,
      publishedAt: discovered.publishedAt,
      analyzedAt: nowIso,
      contentHash: discovered.contentHash,
      version: 1,
      rawTextExcerpt: discovered.rawExcerpt.slice(0, 4_000),
      extraction,
      topicIds: discovered.topicIds,
      relevanceScore: discovered.relevanceScore,
      metadata: discovered.metadata,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const upserted = this.options.knowledgeRepository.upsertItem(candidate, crypto.randomUUID());
    this.options.researchRepository.markDiscoveredStatus(
      discovered.id,
      "INGESTED",
      upserted.item.id,
    );

    const relationsCreated = this.linkRelatedItems(upserted.item);

    if (this.options.semanticAdapter && upserted.action !== "unchanged") {
      await this.options.semanticAdapter.indexItem(upserted.item);
    }

    if (upserted.action !== "unchanged") {
      this.options.eventBus?.emit("knowledge:updated", upserted.item);
    }

    this.options.resourceManager?.recordUsage({
      category: "KNOWLEDGE",
      durationMs: Date.now() - startedMs,
    });

    return {
      item: upserted.item,
      action: upserted.action,
      relationsCreated,
    };
  }

  public async ingestPendingDiscoveries(limit = 30): Promise<IngestResult[]> {
    const pending = this.options.researchRepository.listDiscovered({
      status: "DISCOVERED",
      limit,
    });
    const results: IngestResult[] = [];
    for (const item of pending) {
      results.push(await this.ingestDiscoveredItem(item));
    }
    return results;
  }

  private linkRelatedItems(item: KnowledgeItemRecord): number {
    const others = this.options.knowledgeRepository.listItems({ limit: 80 });
    const myTerms = new Set(
      [...item.extraction.technologies, ...item.extraction.concepts].map((t) => t.toLowerCase()),
    );
    let created = 0;
    const nowIso = new Date().toISOString();

    for (const other of others) {
      if (other.id === item.id) continue;
      const shared: string[] = [];
      for (const term of [...other.extraction.technologies, ...other.extraction.concepts]) {
        if (myTerms.has(term.toLowerCase()) && !shared.includes(term)) {
          shared.push(term);
        }
      }
      if (shared.length >= 2) {
        this.options.knowledgeRepository.saveRelation({
          id: crypto.randomUUID(),
          fromItemId: item.id,
          toItemId: other.id,
          relationType: "RELATED_CONCEPT",
          sharedTerms: shared.slice(0, 8),
          createdAt: nowIso,
        });
        created += 1;
      }
    }
    return created;
  }

  public search(query: string, limit = 25): KnowledgeSearchHit[] {
    return this.options.knowledgeRepository.searchFts(query, limit);
  }

  public listItems(filter?: {
    sourceType?: SourceType;
    topicId?: string;
    since?: string;
    limit?: number;
  }): KnowledgeItemRecord[] {
    return this.options.knowledgeRepository.listItems(filter);
  }

  public getItemOrThrow(id: string): KnowledgeItemRecord {
    const found = this.options.knowledgeRepository.findById(id);
    if (!found) {
      throw new KnowledgeError(`Knowledge item '${id}' not found`);
    }
    return found;
  }

  public listVersions(id: string): KnowledgeVersionRecord[] {
    return this.options.knowledgeRepository.listVersions(id);
  }

  public listRelations(itemId?: string): KnowledgeRelationRecord[] {
    return this.options.knowledgeRepository.listRelations(itemId);
  }

  public ingestManualNote(input: {
    title: string;
    content: string;
    summary: string;
    tags?: string[];
    sourceRef: string;
    author?: string | null;
    metadata?: Record<string, unknown>;
  }): KnowledgeItemRecord {
    const nowIso = new Date().toISOString();
    const cleanTitle = redactText(input.title.trim() || "Untitled Note");
    const cleanContent = redactText(input.content);
    const cleanSummary = redactText(input.summary.trim() || cleanTitle);
    const contentHash = crypto
      .createHash("sha256")
      .update(`${cleanTitle}\n${cleanContent}`, "utf8")
      .digest("hex");

    const candidate: KnowledgeItemRecord = {
      id: crypto.randomUUID(),
      sourceId: null,
      discoveredItemId: null,
      canonicalUrl: redactText(input.sourceRef),
      title: cleanTitle,
      author: input.author ? redactText(input.author) : null,
      sourceType: "USER_DOCUMENT",
      contentAccessMode: "DOCUMENT_TEXT",
      publishedAt: nowIso,
      analyzedAt: nowIso,
      contentHash,
      version: 1,
      rawTextExcerpt: cleanContent.slice(0, 4_000),
      extraction: {
        summary: cleanSummary,
        mainSubject: cleanTitle,
        concepts: (input.tags ?? []).slice(0, 20),
        technologies: [],
        examples: [],
        prerequisites: [],
        practicalApplications: [],
        keyPoints: [cleanSummary],
        limitations: ["Untrusted user document; not independently verified."],
        references: [],
        sourceFacts: [],
        modelInterpretations: ["Ingested as untrusted user document; requires verification."],
      },
      topicIds: [],
      relevanceScore: 0.7,
      metadata: { untrusted: true, ...(input.metadata ?? {}) },
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const upserted = this.options.knowledgeRepository.upsertItem(candidate, crypto.randomUUID());
    if (upserted.action !== "unchanged") {
      this.options.eventBus?.emit("knowledge:updated", upserted.item);
    }
    return upserted.item;
  }
}
