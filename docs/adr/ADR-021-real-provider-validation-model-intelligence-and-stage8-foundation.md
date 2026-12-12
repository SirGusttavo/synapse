# ADR-021 — Real Provider Validation, Persistent Model Intelligence History & Stage 8 Foundation

- **Status:** Accepted
- **Date:** 2026-12-11
- **Branch:** `handoff/synapse-stage7.3-real-provider-validation`
- **Related ADRs:** ADR-019 (Stage 7 AI Orchestration), ADR-020 (Meta Model API & Continuous Validation)

---

## 1. Context

After Stage 7.2 introduced `MetaProvider` and `ModelBenchmarkEngine`, an independent Stage 7.3 audit identified four gaps requiring architectural resolution before advancing to Stage 8:
1. `src/modules/validation/` was standalone (not wired into `SynapseRuntime`, SQLite, Local API, CLI, or `ModelRouter`).
2. External provider validation lacked a unified, financially safe, persistent verification framework capable of tracking real compatibility cells without coercing `UNKNOWN` costs to `$0` or risking unauthorized paid API spend.
3. Benchmark results were ephemeral in-memory reports without longitudinal persistence, regression insights, or confidence-gated integration into `ModelRouter`.
4. Four P0 security/correctness defects surfaced during the targeted audit (vault `credentialRef` binding of reserved internal keys & missing non-Gemini `HUMAN` gates; `TimeoutError` misclassified as `CANCELLED`; post-review consolidation overwrite in `customNodes`; missing HTTPS enforcement on direct `OpenAIProvider`/`AnthropicProvider` construction and direct Meta `-contributor` execution).

---

## 2. Decisions

### 2.1 Append-Only Migration `019` & `SqliteStage73Repository`
- Add append-only Migration `019` (`019-stage73-model-intelligence.ts`) introducing three SQLite tables:
  - `provider_compatibility_matrix`: persistent, verifiable capability, latency, token, cost (`UNKNOWN` preserved as `NULL`), locality, evidence, and confidence matrix per `(provider_id, model_id)`.
  - `model_evaluation_history`: longitudinal scenario-level evaluation records keyed by `benchmark_version`, `dataset_version`, `model_version`, `category`, `evaluation_method` (`DETERMINISTIC` | `INDEPENDENT_RUBRIC`), `score`, `latency_ms`, `time_to_first_token_ms`, `tokens_per_second`, cost, and failure metadata (zero credentials or raw secrets stored).
  - `model_intelligence_insights`: persisted evidence-backed trend/regression insights (`PERFORMANCE_IMPROVEMENT`, `QUALITY_DEGRADATION`, `LATENCY_INCREASE`, `COST_INCREASE`, `INSTABILITY`, `VERSION_REGRESSION`, `CAPABILITY_CHANGE`).

### 2.2 Fail-Closed `ProviderValidationService`
- Reuse `ProviderRegistry`, `ProviderManager`, `AgentGateway`, `ModelCatalog`, `ModelRouter`, `AiExecutionEngine`, and `AiResourceAccountingService` (zero duplicated registries or credential stores).
- Enforce multi-layer financial protection on paid/cloud validation:
  1. Respect `allowPaidProviders` (never mutated by validation).
  2. Require explicit `optInLivePaid: true` (and `HUMAN` Local API gate on `POST /api/ai/providers/validate` when `optInLivePaid: true`).
  3. Require verifiable execution budget (`maxCostUsd` + `pricing.verified === true`); if cost cannot be verified, block fail-closed with `BUDGET_UNVERIFIABLE`.
  4. Enforce strict caps on tokens, requests, and concurrency (`<= 2`).
- Classify locality strictly from `isLoopbackUrl(baseUrl)` and live `metadata.locality` — never label remote Ollama/OpenAI-compatible endpoints as `LOCAL`, and never auto-download local models.

### 2.3 Parity-Enforced `ModelIntelligenceService` & Safe `ModelRouter` Integration
- Group performance profiles and recommendations strictly by identical `(category, benchmarkVersion)` to guarantee task parity.
- Gate adaptive routing priors on minimum sample count (`>= 3`) and `MEDIUM`/`HIGH` confidence, applying a bounded quality bonus (`[-10, +15]`) **strictly after** all hard security, `allowPaidProviders`, `PRIVACY_FIRST`, `MANUAL`, health, capability, and USD budget filters. Benchmark data can never alter actor permissions or bypass policy.

### 2.4 Stage 8.2 Foundation (`IntelligentAgentSelector`) & P0 Remediation
- Implement `IntelligentAgentSelector` (`src/modules/multi-agent/agent-selector.ts`) as the Stage 8.2 foundation, verifying `ActorRegistry` principals and scopes read-only without ever elevating agent privileges.
- Remediate all four P0 blockers (reserved vault key protection + uniform cloud `HUMAN` gates; `TimeoutError -> TIMEOUT` normalization; transitive ancestor post-review immutability lock in `MultiAgentOrchestrator`; HTTPS URL enforcement + Meta `-contributor` direct call block) and key P1 defects (`ControlledSharedContextBuilder` memory-strip regex, atomic benchmark reservations, `dispose()` orchestration cancellation).

---

## 3. Consequences

### Positive
- Zero new production dependencies (remains at 4) and strictly acyclic module graph (`0` file cycles, `0` module cycles, `0` kernel outgoing imports).
- Benchmark runs now feed persistent, auditable Model Intelligence profiles, insights, and safe routing priors automatically.
- Stage 8 architecture, roadmap, and acceptance criteria are formally specified with clear separation between implemented foundations and planned phases.

### Trade-offs & Remaining Constraints
- Live cloud provider compatibility remains `REQUIRES_CREDENTIALS` / `NOT_VERIFIED` until a user configures credentials and explicitly opts in with a verified pricing schedule and USD cap.
- Full Stage 8 dynamic task decomposition, tool execution inside `GovernedAgentRuntime`, and Stage 5/Stage 7 `ProviderRouter` unification remain planned for Stage 8 implementation.
