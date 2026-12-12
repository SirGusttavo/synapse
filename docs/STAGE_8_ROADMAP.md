# SYNAPSE — Stage 8 Implementation Roadmap

> **Status:** `PLANNED` (Blueprint produced during Stage 7.3)
> **Date:** 2026-12-11
> **Prerequisite Baseline:** Stage 7.3 (`handoff/synapse-stage7.3-real-provider-validation`, Migration `019`, CI Linux + Windows green)

---

## Phase Progression Overview

```mermaid
flowchart LR
    P1["8.1 Unified Routing & Runtime Hardening"] --> P2["8.2 Dynamic Task Decomposition"]
    P2 --> P3["8.3 Intelligent Agent Assignment & Tool Governance"]
    P3 --> P4["8.4 Advanced Collaboration & Adaptive Worker Pool"]
    P4 --> P5["8.5 Workspace UI & Live Verification"]
```

---

## Phase 8.1 — Routing Plane Unification & Lifecycle Cohesion
- **Goal:** Eliminate the dual Stage 5 (`ProviderRouter`) vs Stage 7 (`ModelRouter`/`AiExecutionEngine`) telemetry split and finish lifecycle closure consistency.
- **Key Deliverables:**
  1. Refactor `ProviderRouter` into a thin backward-compatible facade over `ModelRouter` + `AiExecutionEngine` (including embeddings accounting).
  2. Synchronize `WorkItem` lifecycle transitions for `MultiAgentOrchestrator`'s `rootWork` so `WorkOrderOrchestrator.computeClosureReadiness()` reaches `canClose: true` cleanly upon independent approval.
  3. Unify `ProviderManager`, `ProviderRegistry`, and `ModelCatalog.health` onto one canonical health store + auto-sync discovered models into `ModelCatalog`.
  4. Consolidate duplicated OpenAI SSE/message wire helpers into a shared `openai-wire.ts`.
- **Dependencies:** Stage 7.3 P0/P1 remediations complete.
- **Complexity:** Medium.

## Phase 8.2 — Dynamic Task Decomposition (`ITaskDecompositionStrategy`)
- **Goal:** Enable governed LLM-assisted goal decomposition into validated multi-agent DAGs with deterministic fallback.
- **Key Deliverables:**
  1. `ITaskDecompositionStrategy` contract and `LlmTaskDecompositionStrategy` implementation.
  2. Pre-execution DAG validator verifying schema, cycles, depth, cost/token estimates, and immutable server-side risk escalation.
  3. Governed partial-failure replanning bounded by `maxReplanAttempts`.
  4. Append-only Migration `020` for persisted decomposition plans and replanning audit lineage.
- **Dependencies:** Phase 8.1 + Stage 7.3 `ModelIntelligenceService`.
- **Complexity:** High.

## Phase 8.3 — Intelligent Agent Assignment & Governed Tool Execution
- **Goal:** Wire Stage 7.3's `IntelligentAgentSelector` directly into `MultiAgentOrchestrator` and enable governed tool execution inside `GovernedAgentRuntime`.
- **Key Deliverables:**
  1. Replace static `pickAgent(role)` in `MultiAgentOrchestrator` with injectable `IAgentAssignmentStrategy` backed by `IntelligentAgentSelector`.
  2. Wire `PolicyEngine`, `WorkspaceGuard`, `ProjectExecutionScopeFactory`, and `ToolRegistry` into `GovernedAgentRuntime` with strict `agent.executionLimits.maxToolCalls` and `principal.capabilities` intersection.
  3. Enforce `ActorRegistry` verification on CLI and Local API mutations uniformly (including denial audit logging).
- **Dependencies:** Phase 8.2 + Stage 7.3 `IntelligentAgentSelector`.
- **Complexity:** High.

## Phase 8.4 — Advanced Collaboration & Adaptive Orchestration
- **Goal:** Enable bounded review-rework loops, backpressure-aware parallel execution, and auditable adaptive strategy selection.
- **Key Deliverables:**
  1. `AdaptiveStrategySelector` (single-agent vs `PARALLEL` vs `HIERARCHICAL` vs `REVIEW_BASED` vs `CONSENSUS`) with explicit audit justification.
  2. Bounded worker-pool scheduler with FIFO backpressure synchronized to `AiResourceAccountingService` concurrency slots.
  3. Bounded `CHANGES_REQUESTED` -> Revision -> Independent Re-review loop honoring `HandoffLedger`'s 3-cycle circuit breaker and preserving the post-review immutability lock.
  4. Explicit partial-failure upstream metadata in `ControlledSharedContextBuilder` and compact SSE delta payloads for `orchestration:updated`.
- **Dependencies:** Phase 8.3.
- **Complexity:** High.

## Phase 8.5 — Operational Workspace UI & Opt-In Live Validation
- **Goal:** Surface Stage 7 / 7.3 / 8 capabilities in the local Workspace UI without adding third-party UI bloat.
- **Key Deliverables:**
  1. Multi-Agent DAG Inspector, Approval Gate Controls, and Live SSE Stream view.
  2. Provider Compatibility Matrix, Model Intelligence Profiles, Insights, and Benchmark Comparison screens (fixing accurate `LOCAL` vs `CLOUD` badges).
  3. Opt-in live smoke validation runbook across provisioned providers (Meta, Gemini, OpenAI, Anthropic, local Ollama).
- **Dependencies:** Phases 8.1–8.4.
- **Complexity:** Medium.
