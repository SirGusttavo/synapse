# SYNAPSE — Memory & Knowledge Validation Report

> **Modules Validated:** `MemoryStore`, `KnowledgePipeline`, `SemanticKnowledge` (`HybridSearch`), `ContextBridge`, `ControlledSharedContextBuilder`, `FileManager` / `WorkspaceGuard`
> **Test Suites:** `tests/integration/memory-knowledge-validation.test.ts`, `tests/unit/context-bridge.test.ts`, `tests/unit/memory-store.test.ts`, `tests/integration/research-knowledge.test.ts`, `tests/unit/semantic-hybrid-search.test.ts`
> **Status:** `VERIFIED`

## 1. Validation Matrix

| Capability | Verification Method | Result |
| --- | --- | :---: |
| **Cross-Session Persistence** | File-backed SQLite restart across two `SynapseRuntime` instances (`rt1` -> `rt2`) | `VERIFIED` |
| **Strict Cross-Project Isolation** | `memoryStore.getById(projB, memA)` returns `null`; `ContextBridge` for Project A contains zero Project B facts | `VERIFIED` |
| **Provenance Preservation** | `origin` (`USER_PROVIDED`, `OBSERVED`, `INFERRED`) and `sourceRef` persisted and preserved across updates | `VERIFIED` |
| **Knowledge Deduplication & Versioning** | `KnowledgePipeline.ingestDiscoveredItem` returns `action: "unchanged"` on identical hash and increments `version` (`action: "updated"`) on changed content | `VERIFIED` |
| **Contradiction & Archival / Invalidation** | `memoryStore.invalidate()` excludes obsolete/contradictory memories from default queries and prevents silent resurrection via `update()` (`MemoryError`) | `VERIFIED` |
| **Secret Redaction on Write** | Embedded API keys (`sk-proj-...`) redacted before SQLite persistence and never returned after restart | `VERIFIED` |
| **Sensitive Path Filtering** | Reading `.env` via `FileManager.readFile` is blocked by `WorkspaceGuard` even within an authorized project directory | `VERIFIED` |
| **Prompt Injection Quarantine** | `HIGH` and `MEDIUM` injections inside upstream artifacts, project summaries, and context bundles are quarantined by `ControlledSharedContextBuilder` | `VERIFIED` |
| **Memory Opt-Out** | Setting `contextRequirements.includeProjectMemories: false` prevents project memory injection into agent system instructions | `VERIFIED` |
| **Context Window Management** | `ContextBridge` enforces `maxChars` bounds and `ControlledSharedContextBuilder` preserves immutable governance restrictions while trimming context | `VERIFIED` |

## 2. Architectural Note on Meta "Active Memory" & "Active Focus"

- **Active Memory:** SYNAPSE deliberately adopts **explicit, opt-in, project-scoped, provenance-backed memory** (`MemoryStore` + `ContextBridge` + `HybridSearch`) rather than passive cross-app behavioral telemetry. No personal inference is derived without explicit user consent or verified project artifacts.
- **Active Focus:** Goal continuity across multi-step sessions is anchored in SQLite-persisted `WorkOrder`, `WorkItem`, and `OrchestrationCheckpointRecord` state rather than fragile in-prompt memory alone.
