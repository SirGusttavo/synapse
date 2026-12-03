import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ValidationError } from "../../src/kernel/errors.js";
import { ResourceManager } from "../../src/modules/autonomy/index.js";
import { KnowledgePipeline } from "../../src/modules/knowledge-pipeline/index.js";
import { ResearchEngine } from "../../src/modules/research-engine/index.js";
import {
  SqliteKnowledgeRepository,
  SqliteResearchRepository,
  SqliteResourceRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-rk-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Stage 4 — Research Engine, YouTube Knowledge Monitor & Knowledge Pipeline (FTS5)", () => {
  it("handles RSS, Atom, YouTube transcripts vs metadata-only, paywalls, dedup, versioning, relations, and FTS5 search", async () => {
    let rssVersion = 1;
    const server = http.createServer((req, res) => {
      if (req.url === "/rss.xml") {
        res.setHeader("Content-Type", "application/rss+xml");
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
          <rss version="2.0"><channel><title>Engineering Feed</title>
            <item>
              <title>SQLite FTS5 and Indexing for Back-end Systems</title>
              <link>https://example.org/sqlite-fts5?utm_source=rss</link>
              <author>Ada Lovelace</author>
              <pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate>
              <description>SQLite FTS5 enables fast local full-text search in Node.js and SQL back-end architectures. Version ${rssVersion} adds BM25 ranking examples with SELECT statements.</description>
            </item>
            <item>
              <title>Gardening Tips for Spring</title>
              <link>https://example.org/gardening</link>
              <description>Water your tomatoes every morning.</description>
            </item>
          </channel></rss>`);
        return;
      }

      if (req.url === "/yt-feed.xml") {
        res.setHeader("Content-Type", "application/atom+xml");
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
            <entry>
              <yt:videoId>vidWithCap1</yt:videoId>
              <title>Designing Multi-Agent Back-end Systems with Python and SQL</title>
              <link rel="alternate" href="https://www.youtube.com/watch?v=vidWithCap1" />
              <author><name>Systems Channel</name></author>
              <published>2026-12-03T09:00:00Z</published>
              <media:description>Architectural walkthrough of SQLite, Python, and AI agents.</media:description>
            </entry>
            <entry>
              <yt:videoId>vidNoCap2</yt:videoId>
              <title>Node.js and TypeScript Back-end Patterns Without Captions</title>
              <link rel="alternate" href="https://www.youtube.com/watch?v=vidNoCap2" />
              <author><name>Systems Channel</name></author>
              <published>2026-12-03T08:00:00Z</published>
              <media:description>Short description for TypeScript back-end patterns.</media:description>
            </entry>
          </feed>`);
        return;
      }

      if (req.url === "/captions/vidWithCap1") {
        res.setHeader("Content-Type", "application/xml");
        res.end(`<transcript>
          <text start="12.0" dur="5.0">Welcome to our deep dive on Python and SQL multi-agent back-end architecture.</text>
          <text start="65.5" dur="6.0">For example, SQLite WAL mode with FTS5 provides reliable local persistence and indexing.</text>
        </transcript>`);
        return;
      }

      if (req.url === "/captions/vidNoCap2") {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }

      if (req.url === "/paywall") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html");
        res.end("<html><body>Please verify you are human via CAPTCHA to continue.</body></html>");
        return;
      }

      if (req.url === "/malformed") {
        res.setHeader("Content-Type", "application/xml");
        res.end("<not-a-valid-feed>broken");
        return;
      }

      res.statusCode = 404;
      res.end("404");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const dir = createTempDir();
    const docPath = path.join(dir, "architecture-note.md");
    fs.writeFileSync(
      docPath,
      "# Back-end SQLite & Python Notes\nUsing SQLite FTS5 with Python ETL pipelines provides deterministic search and strong SQL integrity.\n",
      "utf8",
    );

    const db = new SynapseDatabase(":memory:");
    try {
      const researchRepo = new SqliteResearchRepository(db.db);
      const knowledgeRepo = new SqliteKnowledgeRepository(db.db);
      const resMgr = new ResourceManager(new SqliteResourceRepository(db.db));

      const research = new ResearchEngine({
        repository: researchRepo,
        resourceManager: resMgr,
      });
      const pipeline = new KnowledgePipeline({
        knowledgeRepository: knowledgeRepo,
        researchRepository: researchRepo,
        resourceManager: resMgr,
      });

      // Invalid URL rejected cleanly
      expect(() =>
        research.registerSource({
          name: "Bad proto",
          url: "file:///etc/passwd",
          type: "RSS",
        }),
      ).toThrow(ValidationError);

      // Register topic + sources
      const topic = research.registerTopic({
        name: "Back-end & Data Systems",
        keywords: ["SQLite", "FTS5", "Python", "TypeScript", "SQL", "back-end"],
        priority: "HIGH",
      });

      const rssSrc = research.registerSource({
        name: "Engineering RSS",
        url: `${base}/rss.xml`,
        type: "RSS",
        category: "backend",
      });
      const ytSrc = research.registerSource({
        name: "Systems YouTube Channel",
        url: `${base}/yt-feed.xml`,
        type: "YOUTUBE_CHANNEL",
        category: "youtube",
        config: { transcriptUrlTemplate: `${base}/captions/{videoId}` },
      });
      const gatedSrc = research.registerSource({
        name: "Gated Docs",
        url: `${base}/paywall`,
        type: "OFFICIAL_DOCS",
      });
      const malformedSrc = research.registerSource({
        name: "Malformed RSS",
        url: `${base}/malformed`,
        type: "RSS",
      });
      const localDocSrc = research.registerSource({
        name: "Local Architecture Note",
        url: docPath,
        type: "USER_DOCUMENT",
      });

      // Poll all active sources
      const outcomes = await research.pollActiveSources();
      expect(outcomes.length).toBe(5);

      // RSS filtered out irrelevant gardening item and kept SQLite FTS5 item with canonical URL
      const rssOut = outcomes.find((o) => o.source.id === rssSrc.id);
      expect(rssOut?.newCount).toBe(1);
      expect(rssOut?.skippedIrrelevantCount).toBe(1);
      expect(rssOut?.discovered[0]?.canonicalUrl).toBe("https://example.org/sqlite-fts5");

      // YouTube monitor distinguished TRANSCRIPT_ANALYZED vs METADATA_ONLY
      const ytOut = outcomes.find((o) => o.source.id === ytSrc.id);
      expect(ytOut?.discovered.length).toBe(2);
      const withCap = ytOut?.discovered.find((d) => d.externalId === "vidWithCap1");
      const noCap = ytOut?.discovered.find((d) => d.externalId === "vidNoCap2");
      expect(withCap?.contentAccessMode).toBe("TRANSCRIPT_ANALYZED");
      expect(withCap?.rawExcerpt).toContain("[00:12]");
      expect(noCap?.contentAccessMode).toBe("METADATA_ONLY");

      // Gated CAPTCHA source recorded as INACCESSIBLE (never bypassed!)
      const gatedOut = outcomes.find((o) => o.source.id === gatedSrc.id);
      expect(gatedOut?.warnings.length).toBeGreaterThanOrEqual(1);

      // Malformed RSS returned empty + warning without crashing
      const malOut = outcomes.find((o) => o.source.id === malformedSrc.id);
      expect(malOut?.discovered.length).toBe(0);
      expect(malOut?.warnings.length).toBe(1);

      // Local document ingested
      const docOut = outcomes.find((o) => o.source.id === localDocSrc.id);
      expect(docOut?.discovered[0]?.contentAccessMode).toBe("DOCUMENT_TEXT");

      // Run Knowledge Pipeline over pending discoveries
      const ingested = await pipeline.ingestPendingDiscoveries(50);
      expect(ingested.length).toBeGreaterThanOrEqual(4);

      // Verify structured extraction separates facts vs interpretations and records YouTube limitations
      const ytNoCapItem = ingested.find((i) => i.item.canonicalUrl.includes("vidNoCap2"))?.item;
      expect(ytNoCapItem?.contentAccessMode).toBe("METADATA_ONLY");
      expect(ytNoCapItem?.extraction.limitations.join(" ")).toContain("NOT watched audiovisually");
      expect(ytNoCapItem?.extraction.sourceFacts.length).toBeGreaterThan(0);
      expect(ytNoCapItem?.extraction.modelInterpretations.length).toBeGreaterThan(0);

      // Verify SQLite FTS5 search finds indexed items by keyword
      const ftsHits = pipeline.search("FTS5 SQLite", 10);
      expect(ftsHits.length).toBeGreaterThanOrEqual(2);
      expect(ftsHits.some((h) => h.item.canonicalUrl === "https://example.org/sqlite-fts5")).toBe(
        true,
      );

      // Verify concept relations were automatically linked across items sharing SQLite/Python
      const relations = pipeline.listRelations();
      expect(relations.length).toBeGreaterThanOrEqual(1);

      // Re-poll unchanged RSS -> deduplicated (0 new, 0 updated)
      const secondPoll = await research.pollSource(rssSrc.id);
      expect(secondPoll.newCount).toBe(0);
      expect(secondPoll.updatedCount).toBe(0);

      // Upstream doc changes -> version incremented to v2 with version history preserved
      rssVersion = 2;
      const thirdPoll = await research.pollSource(rssSrc.id);
      expect(thirdPoll.updatedCount).toBe(1);
      const reIngested = await pipeline.ingestPendingDiscoveries(10);
      expect(reIngested[0]?.action).toBe("updated");
      expect(reIngested[0]?.item.version).toBe(2);
      const updatedItemId = reIngested[0]?.item.id;
      expect(updatedItemId).toBeTruthy();
      expect(pipeline.listVersions(updatedItemId as string).length).toBe(2);
      expect(topic.id).toBeTruthy();
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
