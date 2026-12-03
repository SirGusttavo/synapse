import fs from "node:fs";
import path from "node:path";
import { ResearchError } from "../../kernel/errors.js";
import type {
  ContentAccessMode,
  ResearchSourceRecord,
  SourceType,
} from "../../kernel/stage4-types.js";
import type { ResourceManager } from "../autonomy/index.js";
import { redactText } from "../security/index.js";
import {
  canonicalizeUrl,
  extractTextFromPdfBuffer,
  parseRssOrAtomFeed,
  parseTranscriptText,
  stripHtmlToText,
  type TranscriptSegment,
} from "./parsers.js";

export interface FetchedSourceCandidate {
  externalId: string;
  canonicalUrl: string;
  title: string;
  author: string | null;
  publishedAt: string | null;
  contentAccessMode: ContentAccessMode;
  text: string;
  metadata: Record<string, unknown>;
}

export interface ConnectorFetchResult {
  candidates: FetchedSourceCandidate[];
  downloadBytes: number;
  warnings: string[];
}

export interface ConnectorFetchContext {
  source: ResearchSourceRecord;
  resourceManager?: ResourceManager;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ISourceConnector {
  readonly id: string;
  readonly supportedTypes: readonly SourceType[];
  fetchCandidates(ctx: ConnectorFetchContext): Promise<ConnectorFetchResult>;
}

const ANTI_BOT_MARKERS = [
  "captcha",
  "verify you are human",
  "cf-turnstile",
  "g-recaptcha",
  "paywall",
  "subscribe to continue reading",
];

function isPublicHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function safeHttpGetText(
  url: string,
  ctx: ConnectorFetchContext,
): Promise<{ ok: boolean; status: number; text: string; bytes: number; contentType: string }> {
  if (!isPublicHttpUrl(url)) {
    throw new ResearchError(`Unsupported or invalid source URL protocol: '${url}'`);
  }

  const fetchFn = ctx.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timeoutMs = ctx.timeoutMs ?? 15_000;
  const timer = setTimeout(() => controller.abort(new Error("Source fetch timeout")), timeoutMs);

  const onParentAbort = () => controller.abort(ctx.signal?.reason);
  ctx.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        "User-Agent": "SYNAPSE-Knowledge-Radar/0.3 (local-first; respectful-reader)",
        Accept:
          "application/atom+xml, application/rss+xml, application/xml, text/xml, text/html, text/plain, */*;q=0.5",
      },
      signal: controller.signal,
    });

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (contentLength > 0 && ctx.resourceManager) {
      ctx.resourceManager.assertDownloadSizeAllowed(contentLength);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (ctx.resourceManager) {
      ctx.resourceManager.assertDownloadSizeAllowed(buf.byteLength);
    }

    const text = buf.toString("utf8");
    const contentType = res.headers.get("content-type") ?? "";
    return { ok: res.ok, status: res.status, text, bytes: buf.byteLength, contentType };
  } catch (err) {
    throw new ResearchError(
      `Failed to fetch '${redactText(url)}': ${redactText(err instanceof Error ? err.message : String(err))}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener("abort", onParentAbort);
  }
}

function hasAccessGate(status: number, body: string): string | null {
  if (status === 401 || status === 403 || status === 402 || status === 429) {
    return `Access restricted by source (HTTP ${status}); SYNAPSE does not bypass authentication, paywalls, or rate limits.`;
  }
  const lower = body.slice(0, 4_000).toLowerCase();
  for (const marker of ANTI_BOT_MARKERS) {
    if (lower.includes(marker)) {
      return `Source returned an access gate ('${marker}'); SYNAPSE never bypasses CAPTCHAs, DRM, or paywalls.`;
    }
  }
  return null;
}

export class RssAtomConnector implements ISourceConnector {
  public readonly id = "rss-atom";
  public readonly supportedTypes: readonly SourceType[] = ["RSS", "ATOM", "TECH_BLOG"];

  public async fetchCandidates(ctx: ConnectorFetchContext): Promise<ConnectorFetchResult> {
    const res = await safeHttpGetText(ctx.source.url, ctx);
    const gate = hasAccessGate(res.status, res.text);
    if (gate || !res.ok) {
      throw new ResearchError(gate ?? `Feed returned HTTP ${res.status}`);
    }

    const entries = parseRssOrAtomFeed(res.text, ctx.source.url);
    if (entries.length === 0) {
      // Graceful fallback if a TECH_BLOG URL is an HTML article rather than RSS/Atom
      if (ctx.source.type === "TECH_BLOG" && /<html/i.test(res.text)) {
        const parsed = stripHtmlToText(res.text);
        return {
          candidates: [
            {
              externalId: canonicalizeUrl(ctx.source.url),
              canonicalUrl: canonicalizeUrl(ctx.source.url),
              title: parsed.title ?? ctx.source.name,
              author: null,
              publishedAt: null,
              contentAccessMode: "DOCUMENT_TEXT",
              text: parsed.text.slice(0, 20_000),
              metadata: { contentType: res.contentType },
            },
          ],
          downloadBytes: res.bytes,
          warnings: [],
        };
      }
      return {
        candidates: [],
        downloadBytes: res.bytes,
        warnings: [`No RSS/Atom entries found in '${ctx.source.name}'`],
      };
    }

    return {
      candidates: entries.slice(0, 25).map((e) => ({
        externalId: e.externalId,
        canonicalUrl: e.url,
        title: e.title,
        author: e.author,
        publishedAt: e.publishedAt,
        contentAccessMode: e.summary.length >= 60 ? "DOCUMENT_TEXT" : "METADATA_ONLY",
        text: e.summary,
        metadata: { feedUrl: ctx.source.url },
      })),
      downloadBytes: res.bytes,
      warnings: [],
    };
  }
}

/**
 * Respectful YouTube Knowledge Monitor:
 * - Consumes public YouTube Atom feeds (`feeds/videos.xml?channel_id=...` / `playlist_id=...`)
 * - Fetches explicitly available public caption tracks when accessible
 * - Strictly distinguishes METADATA_ONLY vs TRANSCRIPT_ANALYZED vs INACCESSIBLE
 * - NEVER downloads video binaries, NEVER bypasses DRM/auth/CAPTCHAs, and NEVER fabricates summaries.
 */
export class YouTubeMonitorConnector implements ISourceConnector {
  public readonly id = "youtube-monitor";
  public readonly supportedTypes: readonly SourceType[] = ["YOUTUBE_CHANNEL", "YOUTUBE_PLAYLIST"];

  public async fetchCandidates(ctx: ConnectorFetchContext): Promise<ConnectorFetchResult> {
    const feedUrl = this.resolveFeedUrl(ctx.source);
    const res = await safeHttpGetText(feedUrl, ctx);
    const gate = hasAccessGate(res.status, res.text);
    if (gate || !res.ok) {
      throw new ResearchError(gate ?? `YouTube feed returned HTTP ${res.status}`);
    }

    const entries = parseRssOrAtomFeed(res.text, feedUrl);
    const warnings: string[] = [];
    let totalBytes = res.bytes;
    const candidates: FetchedSourceCandidate[] = [];

    const transcriptTemplates = ctx.source.config.transcriptUrlTemplate as string | undefined;
    const maxItems = Math.min(15, Number(ctx.source.config.maxItems ?? 10) || 10);

    for (const entry of entries.slice(0, maxItems)) {
      let accessMode: ContentAccessMode = "METADATA_ONLY";
      let segments: TranscriptSegment[] = [];
      let transcriptText = "";
      let transcriptNote =
        "Transcript/captions unavailable or not accessible; only public video metadata was analyzed (video was NOT watched audiovisually).";

      // Check explicitly configured public transcript endpoint (used for public timedtext or test servers)
      if (transcriptTemplates && entry.youtubeVideoId) {
        const tUrl = transcriptTemplates.replace(
          "{videoId}",
          encodeURIComponent(entry.youtubeVideoId),
        );
        try {
          const tRes = await safeHttpGetText(tUrl, ctx);
          totalBytes += tRes.bytes;
          if (tRes.ok && !hasAccessGate(tRes.status, tRes.text)) {
            segments = parseTranscriptText(tRes.text);
            if (segments.length > 0) {
              accessMode = "TRANSCRIPT_ANALYZED";
              transcriptText = segments.map((s) => `[${s.timecode}] ${s.text}`).join("\n");
              transcriptNote = `Public transcript analyzed (${segments.length} timed segments). Video audiovisual frames were NOT processed.`;
            }
          }
        } catch {
          warnings.push(
            `Transcript unavailable for video '${entry.title}' (${entry.youtubeVideoId})`,
          );
        }
      }

      const combinedText =
        accessMode === "TRANSCRIPT_ANALYZED"
          ? `${entry.summary ? `Description:\n${entry.summary}\n\n` : ""}Transcript:\n${transcriptText}`
          : entry.summary || `Video title: ${entry.title}`;

      candidates.push({
        externalId: entry.youtubeVideoId ?? entry.externalId,
        canonicalUrl: entry.url,
        title: entry.title,
        author: entry.author,
        publishedAt: entry.publishedAt,
        contentAccessMode: accessMode,
        text: combinedText.slice(0, 24_000),
        metadata: {
          youtubeVideoId: entry.youtubeVideoId,
          feedUrl,
          transcriptAvailable: accessMode === "TRANSCRIPT_ANALYZED",
          transcriptNote,
          timecodes: segments
            .slice(0, 15)
            .map((s) => ({ timecode: s.timecode, preview: s.text.slice(0, 80) })),
        },
      });
    }

    return { candidates, downloadBytes: totalBytes, warnings };
  }

  private resolveFeedUrl(source: ResearchSourceRecord): string {
    const raw = source.url.trim();
    if (raw.includes("feeds/videos.xml")) return raw;
    try {
      const u = new URL(raw);
      if (u.hostname.includes("youtube.com")) {
        const listId = u.searchParams.get("list");
        if (listId) {
          return `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}`;
        }
        const channelMatch = /^\/channel\/(UC[a-zA-Z0-9_-]+)/.exec(u.pathname);
        if (channelMatch?.[1]) {
          return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelMatch[1])}`;
        }
      }
    } catch {
      // Fall through to raw URL
    }
    return raw;
  }
}

export class HtmlDocsConnector implements ISourceConnector {
  public readonly id = "html-docs";
  public readonly supportedTypes: readonly SourceType[] = ["OFFICIAL_DOCS", "URL", "GITHUB_REPO"];

  public async fetchCandidates(ctx: ConnectorFetchContext): Promise<ConnectorFetchResult> {
    const targetUrl = this.resolveTargetUrl(ctx.source);
    const res = await safeHttpGetText(targetUrl, ctx);
    const gate = hasAccessGate(res.status, res.text);
    if (gate || !res.ok) {
      return {
        candidates: [
          {
            externalId: canonicalizeUrl(ctx.source.url),
            canonicalUrl: canonicalizeUrl(ctx.source.url),
            title: ctx.source.name,
            author: null,
            publishedAt: null,
            contentAccessMode: "INACCESSIBLE",
            text: "",
            metadata: { httpStatus: res.status, limitation: gate ?? `HTTP ${res.status}` },
          },
        ],
        downloadBytes: res.bytes,
        warnings: [gate ?? `Source returned HTTP ${res.status}`],
      };
    }

    // If GitHub repo releases Atom feed was resolved, parse as Atom
    if (targetUrl.endsWith(".atom") || /<(?:feed|rss)\b/i.test(res.text.slice(0, 500))) {
      const entries = parseRssOrAtomFeed(res.text, targetUrl);
      if (entries.length > 0) {
        return {
          candidates: entries.slice(0, 15).map((e) => ({
            externalId: e.externalId,
            canonicalUrl: e.url,
            title: e.title,
            author: e.author,
            publishedAt: e.publishedAt,
            contentAccessMode: e.summary.length >= 40 ? "DOCUMENT_TEXT" : "METADATA_ONLY",
            text: e.summary,
            metadata: { resolvedUrl: targetUrl },
          })),
          downloadBytes: res.bytes,
          warnings: [],
        };
      }
    }

    const isPlain =
      res.contentType.includes("text/plain") ||
      res.contentType.includes("text/markdown") ||
      targetUrl.endsWith(".md") ||
      targetUrl.endsWith(".txt");

    const parsed = isPlain
      ? { title: ctx.source.name, text: res.text.trim() }
      : stripHtmlToText(res.text);

    return {
      candidates: [
        {
          externalId: canonicalizeUrl(ctx.source.url),
          canonicalUrl: canonicalizeUrl(ctx.source.url),
          title: parsed.title || ctx.source.name,
          author: null,
          publishedAt: null,
          contentAccessMode: parsed.text.length >= 40 ? "DOCUMENT_TEXT" : "METADATA_ONLY",
          text: parsed.text.slice(0, 24_000),
          metadata: { contentType: res.contentType },
        },
      ],
      downloadBytes: res.bytes,
      warnings: [],
    };
  }

  private resolveTargetUrl(source: ResearchSourceRecord): string {
    if (source.type === "GITHUB_REPO") {
      try {
        const u = new URL(source.url);
        const parts = u.pathname.split("/").filter(Boolean);
        if (u.hostname.toLowerCase() === "github.com" && parts.length === 2) {
          return `https://github.com/${parts[0]}/${parts[1]}/releases.atom`;
        }
      } catch {
        // Fallback to raw URL
      }
    }
    return source.url;
  }
}

export class UserDocumentConnector implements ISourceConnector {
  public readonly id = "user-document";
  public readonly supportedTypes: readonly SourceType[] = ["USER_DOCUMENT"];

  public async fetchCandidates(ctx: ConnectorFetchContext): Promise<ConnectorFetchResult> {
    const rawPath = ctx.source.url.startsWith("file://")
      ? new URL(ctx.source.url).pathname
      : ctx.source.url;
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new ResearchError(`User document not found: '${resolved}'`);
    }

    const stat = fs.statSync(resolved);
    if (ctx.resourceManager) {
      ctx.resourceManager.assertDownloadSizeAllowed(stat.size);
    }

    const ext = path.extname(resolved).toLowerCase();
    let text = "";
    const warnings: string[] = [];
    let accessMode: ContentAccessMode = "DOCUMENT_TEXT";

    if (ext === ".pdf") {
      const pdf = extractTextFromPdfBuffer(fs.readFileSync(resolved));
      text = pdf.text;
      if (pdf.limited) {
        accessMode = "METADATA_ONLY";
        warnings.push(
          "PDF appears compressed or scanned; local text extraction yielded limited text without external PDF parser.",
        );
      }
    } else if (ext === ".vtt" || ext === ".srt") {
      const segs = parseTranscriptText(fs.readFileSync(resolved, "utf8"));
      accessMode = segs.length > 0 ? "TRANSCRIPT_ANALYZED" : "METADATA_ONLY";
      text = segs.map((s) => `[${s.timecode}] ${s.text}`).join("\n");
    } else if (ext === ".html" || ext === ".htm") {
      text = stripHtmlToText(fs.readFileSync(resolved, "utf8")).text;
    } else {
      text = fs.readFileSync(resolved, "utf8");
    }

    return {
      candidates: [
        {
          externalId: resolved,
          canonicalUrl: `doc://${path.basename(resolved)}`,
          title: ctx.source.name || path.basename(resolved),
          author: "user-provided",
          publishedAt: stat.mtime.toISOString(),
          contentAccessMode: accessMode,
          text: text.slice(0, 32_000),
          metadata: { localPath: resolved, extension: ext, sizeBytes: stat.size },
        },
      ],
      downloadBytes: stat.size,
      warnings,
    };
  }
}

export class SourceConnectorRegistry {
  private readonly connectors: ISourceConnector[] = [];

  constructor() {
    this.register(new RssAtomConnector());
    this.register(new YouTubeMonitorConnector());
    this.register(new HtmlDocsConnector());
    this.register(new UserDocumentConnector());
  }

  public register(connector: ISourceConnector): void {
    this.connectors.push(connector);
  }

  public resolve(type: SourceType): ISourceConnector {
    const found = this.connectors.find((c) => c.supportedTypes.includes(type));
    if (!found) {
      throw new ResearchError(`No source connector registered for type '${type}'`);
    }
    return found;
  }
}
