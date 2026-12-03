export {
  type ConnectorFetchContext,
  type ConnectorFetchResult,
  type FetchedSourceCandidate,
  HtmlDocsConnector,
  type ISourceConnector,
  RssAtomConnector,
  SourceConnectorRegistry,
  UserDocumentConnector,
  YouTubeMonitorConnector,
} from "./connectors.js";
export {
  type PollSourceOutcome,
  type RegisterSourceInput,
  RegisterSourceInputSchema,
  type RegisterTopicInput,
  RegisterTopicInputSchema,
  ResearchEngine,
  type ResearchEngineOptions,
} from "./engine.js";
export {
  canonicalizeUrl,
  computeContentHash,
  decodeHtmlEntities,
  extractTextFromPdfBuffer,
  formatTimecode,
  type ParsedFeedEntry,
  parseRssOrAtomFeed,
  parseTranscriptText,
  stripHtmlToText,
  type TranscriptSegment,
} from "./parsers.js";
