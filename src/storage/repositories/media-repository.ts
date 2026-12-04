import type { DatabaseSync } from "node:sqlite";
import type { ContentAccessMode } from "../../kernel/stage4-types.js";
import type {
  AudioContentAnalysis,
  AudioMediaFormat,
  AudioTranscriptSegment,
  MediaAssetRecord,
  MediaAssetStatus,
  MediaProvenance,
} from "../../kernel/stage5-types.js";

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface MediaAssetRow {
  id: string;
  project_id: string | null;
  title: string;
  source_url: string | null;
  file_path: string | null;
  format: string;
  sha256: string;
  duration_seconds: number | null;
  language: string | null;
  engine: string | null;
  model: string | null;
  access_mode: string;
  status: string;
  segments_json: string;
  transcript_text: string;
  analysis_json: string | null;
  knowledge_item_id: string | null;
  provenance_json: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export class SqliteMediaRepository {
  constructor(private readonly db: DatabaseSync) {}

  public upsert(asset: MediaAssetRecord): void {
    this.db
      .prepare(
        `INSERT INTO media_assets (
          id, project_id, title, source_url, file_path, format, sha256,
          duration_seconds, language, engine, model, access_mode, status,
          segments_json, transcript_text, analysis_json, knowledge_item_id,
          provenance_json, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          project_id = excluded.project_id,
          title = excluded.title,
          source_url = excluded.source_url,
          file_path = excluded.file_path,
          duration_seconds = excluded.duration_seconds,
          language = excluded.language,
          engine = excluded.engine,
          model = excluded.model,
          access_mode = excluded.access_mode,
          status = excluded.status,
          segments_json = excluded.segments_json,
          transcript_text = excluded.transcript_text,
          analysis_json = excluded.analysis_json,
          knowledge_item_id = excluded.knowledge_item_id,
          provenance_json = excluded.provenance_json,
          error = excluded.error,
          updated_at = excluded.updated_at`,
      )
      .run(
        asset.id,
        asset.projectId,
        asset.title,
        asset.sourceUrl,
        asset.filePath,
        asset.format,
        asset.sha256,
        asset.durationSeconds,
        asset.language,
        asset.engine,
        asset.model,
        asset.accessMode,
        asset.status,
        JSON.stringify(asset.segments),
        asset.transcriptText,
        asset.analysis ? JSON.stringify(asset.analysis) : null,
        asset.knowledgeItemId,
        JSON.stringify(asset.provenance),
        asset.error,
        asset.createdAt,
        asset.updatedAt,
      );
  }

  public findById(id: string): MediaAssetRecord | null {
    const row = this.db.prepare("SELECT * FROM media_assets WHERE id = ?").get(id) as unknown as
      | MediaAssetRow
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  public findBySha256(sha256: string, projectId?: string | null): MediaAssetRecord | null {
    const row = (projectId !== undefined
      ? this.db
          .prepare(
            "SELECT * FROM media_assets WHERE sha256 = ? AND (project_id IS ? OR project_id = ?) ORDER BY updated_at DESC LIMIT 1",
          )
          .get(sha256, projectId, projectId)
      : this.db
          .prepare("SELECT * FROM media_assets WHERE sha256 = ? ORDER BY updated_at DESC LIMIT 1")
          .get(sha256)) as unknown as MediaAssetRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public list(filter?: {
    projectId?: string;
    status?: MediaAssetStatus;
    since?: string;
    limit?: number;
  }): MediaAssetRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.since) {
      clauses.push("created_at >= ?");
      params.push(filter.since);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 50;
    const rows = this.db
      .prepare(`SELECT * FROM media_assets ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as MediaAssetRow[];
    return rows.map((r) => this.mapRow(r));
  }

  public searchTranscripts(query: string, limit = 20): MediaAssetRecord[] {
    const term = `%${query.trim()}%`;
    if (term === "%%") {
      return this.list({ limit });
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM media_assets
         WHERE title LIKE ? OR transcript_text LIKE ? OR COALESCE(analysis_json, '') LIKE ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(term, term, term, limit) as unknown as MediaAssetRow[];
    return rows.map((r) => this.mapRow(r));
  }

  private mapRow(row: MediaAssetRow): MediaAssetRecord {
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      sourceUrl: row.source_url,
      filePath: row.file_path,
      format: row.format as AudioMediaFormat | "transcript",
      sha256: row.sha256,
      durationSeconds: row.duration_seconds,
      language: row.language,
      engine: row.engine,
      model: row.model,
      accessMode: row.access_mode as ContentAccessMode,
      status: row.status as MediaAssetStatus,
      segments: parseJson<AudioTranscriptSegment[]>(row.segments_json, []),
      transcriptText: row.transcript_text,
      analysis: parseJson<AudioContentAnalysis | null>(row.analysis_json, null),
      knowledgeItemId: row.knowledge_item_id,
      provenance: parseJson<MediaProvenance>(row.provenance_json, {
        origin: "LOCAL_FILE",
        method: "unknown",
        engine: null,
        model: null,
        incompleteSegments: 0,
        notes: [],
      }),
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
