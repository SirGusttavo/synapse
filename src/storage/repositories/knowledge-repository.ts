import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../kernel/errors.js";
import type {
  ContentAccessMode,
  DiscoveredItemRecord,
  KnowledgeExtraction,
  KnowledgeItemRecord,
  KnowledgeRelationRecord,
  KnowledgeSearchHit,
  KnowledgeVersionRecord,
  ResearchSourceRecord,
  ResearchTopicRecord,
  SourceErrorEntry,
  SourceStatus,
  SourceType,
} from "../../kernel/stage4-types.js";
import { isSqliteBusyError } from "../database.js";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function wrapDbError(op: string, cause: unknown): never {
  throw new StorageError(
    isSqliteBusyError(cause)
      ? `SQLite busy while executing ${op}`
      : `Storage failure during ${op}: ${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

// --- Research Sources, Topics & Discovered Items ---

interface SourceRow {
  id: string;
  name: string;
  url: string;
  category: string;
  type: string;
  poll_interval_minutes: number;
  status: string;
  last_checked_at: string | null;
  config_json: string;
  error_history_json: string;
  created_at: string;
  updated_at: string;
}

function mapSourceRow(r: SourceRow): ResearchSourceRecord {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    category: r.category,
    type: r.type as SourceType,
    pollIntervalMinutes: r.poll_interval_minutes,
    status: r.status as SourceStatus,
    lastCheckedAt: r.last_checked_at,
    config: parseJson<Record<string, unknown>>(r.config_json, {}),
    errorHistory: parseJson<SourceErrorEntry[]>(r.error_history_json, []),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface TopicRow {
  id: string;
  name: string;
  description: string;
  keywords_json: string;
  knowledge_level: string;
  objectives_json: string;
  source_ids_json: string;
  priority: string;
  poll_interval_minutes: number;
  status: string;
  created_at: string;
  updated_at: string;
}

function mapTopicRow(r: TopicRow): ResearchTopicRecord {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    keywords: parseJson<string[]>(r.keywords_json, []),
    knowledgeLevel: r.knowledge_level as ResearchTopicRecord["knowledgeLevel"],
    objectives: parseJson<string[]>(r.objectives_json, []),
    sourceIds: parseJson<string[]>(r.source_ids_json, []),
    priority: r.priority as ResearchTopicRecord["priority"],
    pollIntervalMinutes: r.poll_interval_minutes,
    status: r.status as ResearchTopicRecord["status"],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

interface DiscoveredRow {
  id: string;
  source_id: string;
  topic_ids_json: string;
  external_id: string;
  canonical_url: string;
  title: string;
  author: string | null;
  published_at: string | null;
  content_access_mode: string;
  raw_excerpt: string;
  content_hash: string;
  relevance_score: number;
  status: string;
  knowledge_item_id: string | null;
  metadata_json: string;
  discovered_at: string;
}

function mapDiscoveredRow(r: DiscoveredRow): DiscoveredItemRecord {
  return {
    id: r.id,
    sourceId: r.source_id,
    topicIds: parseJson<string[]>(r.topic_ids_json, []),
    externalId: r.external_id,
    canonicalUrl: r.canonical_url,
    title: r.title,
    author: r.author,
    publishedAt: r.published_at,
    contentAccessMode: r.content_access_mode as ContentAccessMode,
    rawExcerpt: r.raw_excerpt,
    contentHash: r.content_hash,
    relevanceScore: r.relevance_score,
    status: r.status as DiscoveredItemRecord["status"],
    knowledgeItemId: r.knowledge_item_id,
    metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
    discoveredAt: r.discovered_at,
  };
}

export class SqliteResearchRepository {
  constructor(private readonly db: DatabaseSync) {}

  public saveSource(source: ResearchSourceRecord): ResearchSourceRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO research_sources (
            id, name, url, category, type, poll_interval_minutes, status,
            last_checked_at, config_json, error_history_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            url = excluded.url,
            category = excluded.category,
            type = excluded.type,
            poll_interval_minutes = excluded.poll_interval_minutes,
            status = excluded.status,
            last_checked_at = excluded.last_checked_at,
            config_json = excluded.config_json,
            error_history_json = excluded.error_history_json,
            updated_at = excluded.updated_at`,
        )
        .run(
          source.id,
          source.name,
          source.url,
          source.category,
          source.type,
          source.pollIntervalMinutes,
          source.status,
          source.lastCheckedAt,
          JSON.stringify(source.config),
          JSON.stringify(source.errorHistory.slice(-20)),
          source.createdAt,
          source.updatedAt,
        );
      return source;
    } catch (err) {
      wrapDbError("research.saveSource", err);
    }
  }

  public findSourceById(id: string): ResearchSourceRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM research_sources WHERE id = ?").get(id) as
        | SourceRow
        | undefined;
      return row ? mapSourceRow(row) : null;
    } catch (err) {
      wrapDbError("research.findSourceById", err);
    }
  }

  public findSourceByUrl(url: string): ResearchSourceRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM research_sources WHERE url = ?").get(url) as
        | SourceRow
        | undefined;
      return row ? mapSourceRow(row) : null;
    } catch (err) {
      wrapDbError("research.findSourceByUrl", err);
    }
  }

  public listSources(filter?: {
    status?: SourceStatus;
    type?: SourceType;
  }): ResearchSourceRecord[] {
    try {
      const clauses: string[] = [];
      const args: string[] = [];
      if (filter?.status) {
        clauses.push("status = ?");
        args.push(filter.status);
      }
      if (filter?.type) {
        clauses.push("type = ?");
        args.push(filter.type);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM research_sources ${where} ORDER BY created_at DESC`)
        .all(...args) as unknown as SourceRow[];
      return rows.map(mapSourceRow);
    } catch (err) {
      wrapDbError("research.listSources", err);
    }
  }

  public deleteSource(id: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM research_sources WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("research.deleteSource", err);
    }
  }

  public saveTopic(topic: ResearchTopicRecord): ResearchTopicRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO research_topics (
            id, name, description, keywords_json, knowledge_level, objectives_json,
            source_ids_json, priority, poll_interval_minutes, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            keywords_json = excluded.keywords_json,
            knowledge_level = excluded.knowledge_level,
            objectives_json = excluded.objectives_json,
            source_ids_json = excluded.source_ids_json,
            priority = excluded.priority,
            poll_interval_minutes = excluded.poll_interval_minutes,
            status = excluded.status,
            updated_at = excluded.updated_at`,
        )
        .run(
          topic.id,
          topic.name,
          topic.description,
          JSON.stringify(topic.keywords),
          topic.knowledgeLevel,
          JSON.stringify(topic.objectives),
          JSON.stringify(topic.sourceIds),
          topic.priority,
          topic.pollIntervalMinutes,
          topic.status,
          topic.createdAt,
          topic.updatedAt,
        );
      return topic;
    } catch (err) {
      wrapDbError("research.saveTopic", err);
    }
  }

  public findTopicById(id: string): ResearchTopicRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM research_topics WHERE id = ?").get(id) as
        | TopicRow
        | undefined;
      return row ? mapTopicRow(row) : null;
    } catch (err) {
      wrapDbError("research.findTopicById", err);
    }
  }

  public listTopics(status?: "ACTIVE" | "PAUSED"): ResearchTopicRecord[] {
    try {
      const rows = status
        ? (this.db
            .prepare("SELECT * FROM research_topics WHERE status = ? ORDER BY created_at DESC")
            .all(status) as unknown as TopicRow[])
        : (this.db
            .prepare("SELECT * FROM research_topics ORDER BY created_at DESC")
            .all() as unknown as TopicRow[]);
      return rows.map(mapTopicRow);
    } catch (err) {
      wrapDbError("research.listTopics", err);
    }
  }

  public deleteTopic(id: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM research_topics WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    } catch (err) {
      wrapDbError("research.deleteTopic", err);
    }
  }

  public upsertDiscovered(item: DiscoveredItemRecord): {
    isNew: boolean;
    contentChanged: boolean;
    item: DiscoveredItemRecord;
  } {
    try {
      const existing = this.db
        .prepare("SELECT * FROM discovered_items WHERE source_id = ? AND canonical_url = ?")
        .get(item.sourceId, item.canonicalUrl) as DiscoveredRow | undefined;

      if (existing) {
        const contentChanged = existing.content_hash !== item.contentHash;
        if (!contentChanged && existing.status === "INGESTED") {
          return { isNew: false, contentChanged: false, item: mapDiscoveredRow(existing) };
        }
        const mergedTopicIds = [
          ...new Set([...parseJson<string[]>(existing.topic_ids_json, []), ...item.topicIds]),
        ];
        this.db
          .prepare(
            `UPDATE discovered_items
             SET topic_ids_json = ?, title = ?, author = ?, published_at = ?,
                 content_access_mode = ?, raw_excerpt = ?, content_hash = ?,
                 relevance_score = ?, status = ?, knowledge_item_id = ?, metadata_json = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(mergedTopicIds),
            item.title,
            item.author,
            item.publishedAt,
            item.contentAccessMode,
            item.rawExcerpt,
            item.contentHash,
            Math.max(existing.relevance_score, item.relevanceScore),
            contentChanged ? "DISCOVERED" : item.status,
            item.knowledgeItemId ?? existing.knowledge_item_id,
            JSON.stringify(item.metadata),
            existing.id,
          );
        const updated = this.db
          .prepare("SELECT * FROM discovered_items WHERE id = ?")
          .get(existing.id) as unknown as DiscoveredRow;
        return { isNew: false, contentChanged, item: mapDiscoveredRow(updated) };
      }

      this.db
        .prepare(
          `INSERT INTO discovered_items (
            id, source_id, topic_ids_json, external_id, canonical_url, title, author,
            published_at, content_access_mode, raw_excerpt, content_hash,
            relevance_score, status, knowledge_item_id, metadata_json, discovered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          item.id,
          item.sourceId,
          JSON.stringify(item.topicIds),
          item.externalId,
          item.canonicalUrl,
          item.title,
          item.author,
          item.publishedAt,
          item.contentAccessMode,
          item.rawExcerpt,
          item.contentHash,
          item.relevanceScore,
          item.status,
          item.knowledgeItemId,
          JSON.stringify(item.metadata),
          item.discoveredAt,
        );
      return { isNew: true, contentChanged: true, item };
    } catch (err) {
      wrapDbError("research.upsertDiscovered", err);
    }
  }

  public markDiscoveredStatus(
    id: string,
    status: DiscoveredItemRecord["status"],
    knowledgeItemId?: string | null,
  ): void {
    try {
      this.db
        .prepare(
          "UPDATE discovered_items SET status = ?, knowledge_item_id = COALESCE(?, knowledge_item_id) WHERE id = ?",
        )
        .run(status, knowledgeItemId ?? null, id);
    } catch (err) {
      wrapDbError("research.markDiscoveredStatus", err);
    }
  }

  public listDiscovered(filter?: {
    sourceId?: string;
    status?: DiscoveredItemRecord["status"];
    since?: string;
    limit?: number;
  }): DiscoveredItemRecord[] {
    try {
      const clauses: string[] = [];
      const args: Array<string | number> = [];
      if (filter?.sourceId) {
        clauses.push("source_id = ?");
        args.push(filter.sourceId);
      }
      if (filter?.status) {
        clauses.push("status = ?");
        args.push(filter.status);
      }
      if (filter?.since) {
        clauses.push("discovered_at >= ?");
        args.push(filter.since);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.min(200, Math.max(1, filter?.limit ?? 50));
      args.push(limit);
      const rows = this.db
        .prepare(`SELECT * FROM discovered_items ${where} ORDER BY discovered_at DESC LIMIT ?`)
        .all(...args) as unknown as DiscoveredRow[];
      return rows.map(mapDiscoveredRow);
    } catch (err) {
      wrapDbError("research.listDiscovered", err);
    }
  }
}

// --- Knowledge Items, Versions, Relations & FTS5 Index ---

interface KnowledgeRow {
  id: string;
  source_id: string | null;
  discovered_item_id: string | null;
  canonical_url: string;
  title: string;
  author: string | null;
  source_type: string;
  content_access_mode: string;
  published_at: string | null;
  analyzed_at: string;
  content_hash: string;
  version: number;
  raw_text_excerpt: string;
  extraction_json: string;
  topic_ids_json: string;
  relevance_score: number;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

function mapKnowledgeRow(r: KnowledgeRow): KnowledgeItemRecord {
  return {
    id: r.id,
    sourceId: r.source_id,
    discoveredItemId: r.discovered_item_id,
    canonicalUrl: r.canonical_url,
    title: r.title,
    author: r.author,
    sourceType: r.source_type as SourceType,
    contentAccessMode: r.content_access_mode as ContentAccessMode,
    publishedAt: r.published_at,
    analyzedAt: r.analyzed_at,
    contentHash: r.content_hash,
    version: r.version,
    rawTextExcerpt: r.raw_text_excerpt,
    extraction: parseJson<KnowledgeExtraction>(r.extraction_json, {
      summary: "",
      mainSubject: "",
      concepts: [],
      technologies: [],
      examples: [],
      prerequisites: [],
      practicalApplications: [],
      keyPoints: [],
      limitations: [],
      references: [],
      sourceFacts: [],
      modelInterpretations: [],
    }),
    topicIds: parseJson<string[]>(r.topic_ids_json, []),
    relevanceScore: r.relevance_score,
    metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toSafeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*():^]/g, "").trim())
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

export class SqliteKnowledgeRepository {
  constructor(private readonly db: DatabaseSync) {}

  private syncFtsRow(item: KnowledgeItemRecord): void {
    this.db.prepare("DELETE FROM knowledge_fts WHERE item_id = ?").run(item.id);
    this.db
      .prepare(
        `INSERT INTO knowledge_fts (
          item_id, title, main_subject, summary, concepts, technologies, raw_excerpt
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.title,
        item.extraction.mainSubject,
        item.extraction.summary,
        item.extraction.concepts.join(" "),
        item.extraction.technologies.join(" "),
        item.rawTextExcerpt,
      );
  }

  public upsertItem(
    item: KnowledgeItemRecord,
    versionId: string,
  ): { item: KnowledgeItemRecord; action: "created" | "updated" | "unchanged" } {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const existing = this.db
          .prepare("SELECT * FROM knowledge_items WHERE canonical_url = ?")
          .get(item.canonicalUrl) as KnowledgeRow | undefined;

        if (existing && existing.content_hash === item.contentHash) {
          this.db.exec("COMMIT");
          return { item: mapKnowledgeRow(existing), action: "unchanged" };
        }

        if (existing) {
          const nextVersion = existing.version + 1;
          const mergedTopics = [
            ...new Set([...parseJson<string[]>(existing.topic_ids_json, []), ...item.topicIds]),
          ];
          const updated: KnowledgeItemRecord = {
            ...item,
            id: existing.id,
            version: nextVersion,
            topicIds: mergedTopics,
            createdAt: existing.created_at,
            updatedAt: item.analyzedAt,
          };

          this.db
            .prepare(
              `UPDATE knowledge_items
               SET source_id = ?, discovered_item_id = ?, title = ?, author = ?,
                   source_type = ?, content_access_mode = ?, published_at = ?,
                   analyzed_at = ?, content_hash = ?, version = ?, raw_text_excerpt = ?,
                   extraction_json = ?, topic_ids_json = ?, relevance_score = ?,
                   metadata_json = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(
              updated.sourceId,
              updated.discoveredItemId,
              updated.title,
              updated.author,
              updated.sourceType,
              updated.contentAccessMode,
              updated.publishedAt,
              updated.analyzedAt,
              updated.contentHash,
              updated.version,
              updated.rawTextExcerpt,
              JSON.stringify(updated.extraction),
              JSON.stringify(updated.topicIds),
              updated.relevanceScore,
              JSON.stringify(updated.metadata),
              updated.updatedAt,
              updated.id,
            );

          this.db
            .prepare(
              `INSERT INTO knowledge_versions (id, knowledge_item_id, version, content_hash, summary, analyzed_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              versionId,
              updated.id,
              updated.version,
              updated.contentHash,
              updated.extraction.summary,
              updated.analyzedAt,
            );

          this.syncFtsRow(updated);
          this.db.exec("COMMIT");
          return { item: updated, action: "updated" };
        }

        this.db
          .prepare(
            `INSERT INTO knowledge_items (
              id, source_id, discovered_item_id, canonical_url, title, author,
              source_type, content_access_mode, published_at, analyzed_at,
              content_hash, version, raw_text_excerpt, extraction_json,
              topic_ids_json, relevance_score, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            item.id,
            item.sourceId,
            item.discoveredItemId,
            item.canonicalUrl,
            item.title,
            item.author,
            item.sourceType,
            item.contentAccessMode,
            item.publishedAt,
            item.analyzedAt,
            item.contentHash,
            item.version,
            item.rawTextExcerpt,
            JSON.stringify(item.extraction),
            JSON.stringify(item.topicIds),
            item.relevanceScore,
            JSON.stringify(item.metadata),
            item.createdAt,
            item.updatedAt,
          );

        this.db
          .prepare(
            `INSERT INTO knowledge_versions (id, knowledge_item_id, version, content_hash, summary, analyzed_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            versionId,
            item.id,
            item.version,
            item.contentHash,
            item.extraction.summary,
            item.analyzedAt,
          );

        this.syncFtsRow(item);
        this.db.exec("COMMIT");
        return { item, action: "created" };
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      wrapDbError("knowledge.upsertItem", err);
    }
  }

  public findById(id: string): KnowledgeItemRecord | null {
    try {
      const row = this.db.prepare("SELECT * FROM knowledge_items WHERE id = ?").get(id) as
        | KnowledgeRow
        | undefined;
      return row ? mapKnowledgeRow(row) : null;
    } catch (err) {
      wrapDbError("knowledge.findById", err);
    }
  }

  public findByCanonicalUrl(url: string): KnowledgeItemRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM knowledge_items WHERE canonical_url = ?")
        .get(url) as KnowledgeRow | undefined;
      return row ? mapKnowledgeRow(row) : null;
    } catch (err) {
      wrapDbError("knowledge.findByCanonicalUrl", err);
    }
  }

  public listItems(filter?: {
    sourceType?: SourceType;
    topicId?: string;
    since?: string;
    limit?: number;
  }): KnowledgeItemRecord[] {
    try {
      const clauses: string[] = [];
      const args: Array<string | number> = [];
      if (filter?.sourceType) {
        clauses.push("source_type = ?");
        args.push(filter.sourceType);
      }
      if (filter?.since) {
        clauses.push("updated_at >= ?");
        args.push(filter.since);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.min(200, Math.max(1, filter?.limit ?? 80));
      args.push(limit);
      const rows = this.db
        .prepare(`SELECT * FROM knowledge_items ${where} ORDER BY updated_at DESC LIMIT ?`)
        .all(...args) as unknown as KnowledgeRow[];
      let items = rows.map(mapKnowledgeRow);
      if (filter?.topicId) {
        items = items.filter((i) => i.topicIds.includes(filter.topicId as string));
      }
      return items;
    } catch (err) {
      wrapDbError("knowledge.listItems", err);
    }
  }

  public searchFts(query: string, limit = 25): KnowledgeSearchHit[] {
    const safeQuery = toSafeFtsQuery(query);
    if (!safeQuery) {
      return this.listItems({ limit }).map((item) => ({
        item,
        rank: 0,
        matchedSnippet: item.extraction.summary.slice(0, 180),
      }));
    }
    try {
      const rows = this.db
        .prepare(
          `SELECT ki.*, bm25(knowledge_fts) AS rank,
                  snippet(knowledge_fts, 3, '[', ']', '...', 18) AS matched_snippet
           FROM knowledge_fts
           JOIN knowledge_items ki ON ki.id = knowledge_fts.item_id
           WHERE knowledge_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(safeQuery, Math.min(100, Math.max(1, limit))) as unknown as Array<
        KnowledgeRow & { rank: number; matched_snippet: string }
      >;
      return rows.map((r) => ({
        item: mapKnowledgeRow(r),
        rank: Number(r.rank ?? 0),
        matchedSnippet: r.matched_snippet || r.title,
      }));
    } catch (err) {
      wrapDbError("knowledge.searchFts", err);
    }
  }

  public listVersions(knowledgeItemId: string): KnowledgeVersionRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM knowledge_versions WHERE knowledge_item_id = ? ORDER BY version DESC",
        )
        .all(knowledgeItemId) as unknown as Array<{
        id: string;
        knowledge_item_id: string;
        version: number;
        content_hash: string;
        summary: string;
        analyzed_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        knowledgeItemId: r.knowledge_item_id,
        version: r.version,
        contentHash: r.content_hash,
        summary: r.summary,
        analyzedAt: r.analyzed_at,
      }));
    } catch (err) {
      wrapDbError("knowledge.listVersions", err);
    }
  }

  public saveRelation(rel: KnowledgeRelationRecord): void {
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO knowledge_relations
           (id, from_item_id, to_item_id, relation_type, shared_terms_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rel.id,
          rel.fromItemId,
          rel.toItemId,
          rel.relationType,
          JSON.stringify(rel.sharedTerms),
          rel.createdAt,
        );
    } catch (err) {
      wrapDbError("knowledge.saveRelation", err);
    }
  }

  public listRelations(itemId?: string): KnowledgeRelationRecord[] {
    try {
      const rows = itemId
        ? (this.db
            .prepare(
              `SELECT * FROM knowledge_relations
               WHERE from_item_id = ? OR to_item_id = ?
               ORDER BY created_at DESC LIMIT 100`,
            )
            .all(itemId, itemId) as unknown as Array<{
            id: string;
            from_item_id: string;
            to_item_id: string;
            relation_type: string;
            shared_terms_json: string;
            created_at: string;
          }>)
        : (this.db
            .prepare("SELECT * FROM knowledge_relations ORDER BY created_at DESC LIMIT 200")
            .all() as unknown as Array<{
            id: string;
            from_item_id: string;
            to_item_id: string;
            relation_type: string;
            shared_terms_json: string;
            created_at: string;
          }>);
      return rows.map((r) => ({
        id: r.id,
        fromItemId: r.from_item_id,
        toItemId: r.to_item_id,
        relationType: r.relation_type as KnowledgeRelationRecord["relationType"],
        sharedTerms: parseJson<string[]>(r.shared_terms_json, []),
        createdAt: r.created_at,
      }));
    } catch (err) {
      wrapDbError("knowledge.listRelations", err);
    }
  }
}
