# ADR-020 — Official Meta Model API Adapter & Continuous Validation Engine

- **Status:** Accepted
- **Date:** 2026-12-11
- **Branch:** `handoff/synapse-stage7.2-continuous-validation-20261211`
- **Related ADRs:** ADR-014 (Local AI Intelligence), ADR-019 (Stage 7 Provider Infrastructure & Multi-Agent Orchestration)

---

## 1. Context

Following Stage 7 (multi-provider infrastructure and multi-agent orchestration), SYNAPSE required:
1. An evidence-based technical assessment and, if publicly documented, a governed adapter for the **Meta Muse / Meta Model API** ecosystem.
2. A reusable, vendor-neutral **Continuous Validation & Model Benchmark Engine** capable of measuring models across standardized tasks, enforcing anti-self-evaluation and hard resource caps, and structuring automated verification into repeatable tiers without adding third-party runtime bloat.

---

## 2. Decisions

### 2.1 Independent `MetaProvider` Over Native `fetch`
- **Official Public Surface Only:** Implement `src/modules/agent-gateway/providers/meta.provider.ts` targeting exclusively Meta's documented public API (`https://api.meta.ai/v1`, Bearer token via `CredentialVault` key `provider.meta.api_key` or env `META_MODEL_API_KEY`/`MODEL_API_KEY`/`META_API_KEY`). Private/consumer Muse application endpoints are strictly excluded.
- **Zero New Dependencies:** Use Node.js 22+ built-in `fetch` and `AbortSignal` rather than adding an external SDK dependency, preserving SYNAPSE's 4 production dependencies (`@google/genai`, `commander`, `pino`, `zod`).
- **Explicit Model Scoping:** Register verified public hosted models (`muse-wonder-1.0`, `muse-spark-1.3`, `muse-ember-1.1`) in `ModelCatalog` with `pricing.verified: false` by default until programmatically verified against live billing metadata. Exclude `muse-wonder-full-1.0` (consumer/power subscription only, not exposed via public API). Document `muse-spark-open` as self-hosted via `OpenAICompatibleProvider` / `OllamaProvider`.
- **Privacy-Safe Discovery Default:** Any `-contributor` model variants returned by `/v1/models` (which grant Meta training rights on prompts/completions) MUST be marked `enabled: false` by default during discovery.
- **Governance Unchanged:** `MetaProvider` is classified as remote/paid (`isLocal: false`, `isPaid: true`) and passes through `ProviderRegistry`, `ModelRouter`, `AiExecutionEngine`, `allowPaidProviders`, and `AiResourceAccountingService` identically to Gemini, OpenAI, and Anthropic.

### 2.2 Decoupled `src/modules/validation/` Benchmark & Continuous Validation Module
- **Pure Kernel Types:** Place benchmark and validation contracts in `src/kernel/validation-types.ts` with zero outgoing imports outside `src/kernel/`.
- **Engine Placement:** Place `ModelBenchmarkEngine` and standardized 6-category benchmark scenarios in `src/modules/validation/`, importing only from `src/kernel/` and `src/modules/ai-intelligence/` to keep the module dependency graph strictly acyclic (`0` file cycles, `0` module cycles).
- **Integrity Rules:**
  - Enforce identical tasks across all candidates in a benchmark run.
  - Reject self-evaluation (`candidate === judge`) with `PolicyDeniedError`.
  - Enforce hard caps (`maxTotalDurationMs`, `maxTotalTokens`, `maxTotalCostUsd`, `maxConcurrency`, `maxRepetitions`) with immediate short-circuit halt on `limitBreached`.
  - Never fabricate costs; report unverified pricing as `UNKNOWN`.
- **Tiered Test Scripts:** Expose `test:unit`, `test:integration`, `test:security`, `test:e2e`, and `audit:deps` in `package.json`, keeping live cloud provider tests strictly opt-in (`SYNAPSE_LIVE_GEMINI_TEST=1`, `SYNAPSE_LIVE_META_TEST=1`).

---

## 3. Consequences

### Positive
- SYNAPSE now supports 6 provider adapters (`ollama`, `openai-compatible`, `gemini`, `openai`, `anthropic`, `meta`) behind one unified contract with zero new production dependencies.
- User data is protected by default against Meta Contributor Mode training opt-in and against silent paid-provider fallback (`allowPaidProviders: false`).
- Benchmarks, multi-agent stress suites, memory/knowledge validation, adversarial security suites, and long-horizon E2E evaluations are repeatable and CI-ready.

### Trade-offs & Limitations
- Live Meta API calls remain `BLOCKED_BY_CREDENTIALS` until a developer configures `META_MODEL_API_KEY` and opts in via `SYNAPSE_LIVE_META_TEST=1`.
- Reference pricing in `ModelCatalog` must be periodically audited and remains flagged `verified: false` unless explicitly confirmed.
