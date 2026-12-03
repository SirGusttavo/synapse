import crypto from "node:crypto";

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

export function stripHtmlToText(html: string): { title: string | null; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim()
    : null;

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<\/?(?:p|div|h[1-6]|li|br|tr|section|article|blockquote)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text };
}

export function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    u.hash = "";
    const trackingParams = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "fbclid",
      "gclid",
      "ref",
    ];
    for (const p of trackingParams) {
      u.searchParams.delete(p);
    }
    u.hostname = u.hostname.toLowerCase();
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function computeContentHash(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export interface ParsedFeedEntry {
  externalId: string;
  url: string;
  title: string;
  author: string | null;
  publishedAt: string | null;
  summary: string;
  youtubeVideoId: string | null;
}

function extractTag(block: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  if (!m?.[1]) return null;
  return decodeHtmlEntities(m[1]).trim();
}

function extractAtomLink(block: string): string | null {
  const altMatch = /<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["'][^>]*\/?>/i.exec(
    block,
  );
  if (altMatch?.[1]) return decodeHtmlEntities(altMatch[1]).trim();
  const hrefMatch = /<link[^>]+href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (hrefMatch?.[1]) return decodeHtmlEntities(hrefMatch[1]).trim();
  return extractTag(block, "link");
}

function normalizeIsoDate(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

/**
 * Parses both RSS 2.0 (`<item>`) and Atom 1.0 / YouTube feeds (`<entry>`) without external XML deps.
 */
export function parseRssOrAtomFeed(xml: string, fallbackBaseUrl: string): ParsedFeedEntry[] {
  const entries: ParsedFeedEntry[] = [];
  const isAtom = /<entry[\s>]/i.test(xml);
  const blockRegex = isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi;

  let match = blockRegex.exec(xml);
  while (match !== null) {
    const block = match[0];
    const title = (extractTag(block, "title") ?? "").replace(/\s+/g, " ").trim();
    const rawLink = isAtom ? extractAtomLink(block) : extractTag(block, "link");
    const ytVideoId = extractTag(block, "yt:videoId");
    const link =
      rawLink || (ytVideoId ? `https://www.youtube.com/watch?v=${ytVideoId}` : fallbackBaseUrl);

    const externalId =
      ytVideoId ?? extractTag(block, "id") ?? extractTag(block, "guid") ?? canonicalizeUrl(link);

    const authorBlock = extractTag(block, "author");
    const author =
      (authorBlock ? (extractTag(authorBlock, "name") ?? authorBlock) : null) ??
      extractTag(block, "dc:creator") ??
      null;

    const publishedAt = normalizeIsoDate(
      extractTag(block, "published") ??
        extractTag(block, "pubDate") ??
        extractTag(block, "updated"),
    );

    const rawDesc =
      extractTag(block, "content:encoded") ??
      extractTag(block, "content") ??
      extractTag(block, "media:description") ??
      extractTag(block, "description") ??
      extractTag(block, "summary") ??
      "";
    const summary = stripHtmlToText(rawDesc).text;

    if (title || link) {
      entries.push({
        externalId,
        url: canonicalizeUrl(link),
        title: title || link,
        author: author ? author.replace(/<[^>]+>/g, "").trim() : null,
        publishedAt,
        summary,
        youtubeVideoId: ytVideoId,
      });
    }
    match = blockRegex.exec(xml);
  }

  return entries;
}

export interface TranscriptSegment {
  startSec: number;
  timecode: string;
  text: string;
}

export function formatTimecode(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/**
 * Parses YouTube timedtext XML (`<text start="12.5" dur="3.2">...</text>`) or WebVTT captions.
 */
export function parseTranscriptText(raw: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  if (/<text\b/i.test(raw)) {
    const re = /<text\b[^>]*start=["']([\d.]+)["'][^>]*>([\s\S]*?)<\/text>/gi;
    let m = re.exec(raw);
    while (m !== null) {
      const startSec = Number(m[1] ?? 0);
      const text = decodeHtmlEntities(m[2] ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (text) {
        segments.push({ startSec, timecode: formatTimecode(startSec), text });
      }
      m = re.exec(raw);
    }
    return segments;
  }

  // Basic WebVTT / SRT parsing
  const lines = raw.split(/\r?\n/);
  let currentSec = 0;
  let currentTc = "00:00";
  const tcRe = /(\d{2}):(\d{2})(?::(\d{2}))?[.,]\d{3}\s*-->/;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "WEBVTT" || /^\d+$/.test(trimmed)) continue;
    const tcMatch = tcRe.exec(trimmed);
    if (tcMatch) {
      const a = Number(tcMatch[1] ?? 0);
      const b = Number(tcMatch[2] ?? 0);
      const c = tcMatch[3] ? Number(tcMatch[3]) : null;
      currentSec = c !== null ? a * 3600 + b * 60 + c : a * 60 + b;
      currentTc = formatTimecode(currentSec);
      continue;
    }
    const clean = trimmed.replace(/<[^>]+>/g, "").trim();
    if (clean) {
      segments.push({ startSec: currentSec, timecode: currentTc, text: clean });
    }
  }
  return segments;
}

/**
 * Lightweight local PDF text extractor for uncompressed text streams (no external PDF binary).
 * Explicitly reports when a PDF is compressed/scanned so SYNAPSE never fabricates missing text.
 */
export function extractTextFromPdfBuffer(buf: Buffer): { text: string; limited: boolean } {
  const latin = buf.toString("latin1");
  const matches = latin.match(/\(([^()\\]{4,200})\)\s*Tj/g) ?? [];
  const extracted = matches
    .map((m) => m.replace(/^\(/, "").replace(/\)\s*Tj$/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (extracted.length >= 20) {
    return { text: extracted, limited: false };
  }
  return {
    text: "",
    limited: true,
  };
}
