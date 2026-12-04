export {
  type BuildContextInput,
  ContextBridge,
  type ContextBridgeOptions,
  type ContextualKnowledgeSnippet,
  DEFAULT_CONTEXT_MAX_CHARS,
  type IContextBridge,
  MIN_CONTEXT_MAX_CHARS,
} from "./bridge.js";
export {
  type IContextSelectionStrategy,
  RelevancePriorityRecencyStrategy,
  type ScoredMemoryEntry,
} from "./strategy.js";
