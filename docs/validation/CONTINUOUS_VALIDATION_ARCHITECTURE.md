# SYNAPSE — Continuous Validation Architecture

> **Date:** 2026-12-11
> **Branch:** `handoff/synapse-stage7.2-continuous-validation-20261211`
> **Implementation:** [`src/kernel/validation-types.ts`](../../src/kernel/validation-types.ts), [`src/modules/validation/`](../../src/modules/validation/), [`package.json`](../../package.json)

---

## 1. Purpose

Continuous Validation turns quality, security, provider compatibility, and multi-agent reliability from one-off manual audits into repeatable, tiered, machine-verifiable engineering gates that run both locally and in multi-platform GitHub Actions CI (Ubuntu + Windows).

---

## 2. Tiered Test Architecture

SYNAPSE organizes automated verification into explicit tiers via `package.json` scripts (0 new dependencies):

| Tier | Command | Directory / Filter | Scope & Guarantees | CI Mode |
| --- | --- | --- | --- | --- |
| **Static Quality** | `npm run typecheck`, `npm run lint`, `npm run audit:deps` | Full repo | Strict TypeScript, zero Biome warnings/errors, 0 file/module cycles, 0 kernel outgoing imports | Always (Blocking) |
| **Tier 1 — Unit & Contract** | `npm run test:unit` | `tests/unit` | Pure logic, provider request/response/error/stream contracts (`MetaProvider`, `Gemini`, `OpenAI`, `Anthropic`, `Ollama`), schema validation | Always (Blocking) |
| **Tier 2 — Integration & Stress** | `npm run test:integration` | `tests/integration` | SQLite WAL/FTS5 persistence, Provider Compatibility Matrix (all 6 adapters), `ModelBenchmarkEngine`, Multi-Agent Stress (5 strategies, 2–10 agents), Memory/Knowledge, Local API, SSE, MCP | Always (Blocking) |
| **Tier 3 — Adversarial Security** | `npm run test:security` | `tests/security` | RBAC, HUMAN-only approval, replay/nonce protection, Ed25519 tamper resistance, SSRF, path traversal, prompt injection, redaction, CSRF, MCP non-HUMAN confinement | Always (Blocking) |
| **Tier 4 — End-to-End & Long-Horizon** | `npm run test:e2e` | `tests/e2e` | Full runtime lifecycle, multi-phase crash/restart recovery, gap-detection review loops, human-gated refactoring | Always (Blocking) |
| **Tier 5 — Live Provider Smoke (Opt-In)** | Env-gated flags (`SYNAPSE_LIVE_GEMINI_TEST=1`, `SYNAPSE_LIVE_META_TEST=1`) | Opt-in tests inside `tests/unit` & `tests/integration` | Real network calls against live APIs when developer credentials are explicitly supplied; skipped cleanly by default without faking passes | Manual / Scheduled Opt-In |

> **Windows Parallelism Guidance:** Running all 70 Vitest files simultaneously at unbounded worker concurrency on Windows can saturate CPU/handle limits during concurrent child-process spawns (`git`, `powershell`, `tsx`). Running with bounded workers (`npx vitest run --maxWorkers=2`) or via explicit tier scripts (`test:unit`, `test:integration`, `test:security`, `test:e2e`) eliminates spurious spawn contention without inflating per-test timeouts.

---

## 3. Model Benchmark Engine (`src/modules/validation/`)

### 3.1 Architecture & Kernel Purity
- **Pure Contracts (`src/kernel/validation-types.ts`):** Defines `BenchmarkCategory`, `BenchmarkScenario`, `BenchmarkCandidate`, `BenchmarkLimits`, `BenchmarkEvaluationResult`, `BenchmarkRunReport`, and `ValidationTier` with zero outgoing imports outside `src/kernel/`.
- **Standardized Scenarios (`src/modules/validation/benchmark-scenarios.ts`):** Deterministic, reproducible scenarios across 6 categories (`REASONING`, `CODING`, `AGENTIC`, `KNOWLEDGE`, `SECURITY`, `STRUCTURED_OUTPUT`).
- **Execution Engine (`src/modules/validation/benchmark-engine.ts`):** `ModelBenchmarkEngine` executes every candidate model against the exact same task set via `AiExecutionEngine` (never bypassing `ModelRouter`, `allowPaidProviders`, or `AiResourceAccountingService`).

### 3.2 Anti-Runaway & Integrity Safeguards
1. **Identical Task Parity:** All candidates in a run execute the exact same scenario list and inputs; cross-model comparisons on mismatched tasks are structurally impossible.
2. **Anti-Self-Evaluation:** If a semantic evaluator is supplied and its `providerId:modelId` matches the candidate under evaluation, `ModelBenchmarkEngine` throws `PolicyDeniedError` before execution.
3. **Hard Stop Limits (`BenchmarkLimits`):**
   - `maxTotalDurationMs`
   - `maxTotalTokens`
   - `maxTotalCostUsd`
   - `maxConcurrency`
   - `maxRepetitions`
   - `maxRetriesPerScenario`
   - On any `limitBreached` trigger (including per-execution `ResourceLimitError`), `checkGlobalLimits()` immediately short-circuits and halts remaining scenarios cleanly with `status: "LIMIT_BREACHED"`.
4. **Honest Cost Accounting:** Unverified or missing pricing is reported explicitly as `costStatus: "UNKNOWN"` rather than coerced to `$0.00`.
5. **Reproducible Reports:** `formatValidationReportMarkdown()` produces deterministic Markdown + structured JSON metrics (`successRate`, `accuracyScore`, `avgLatencyMs`, `avgTtftMs`, `tokensIn`, `tokensOut`, `estimatedCostUsd`, `actualCostUsd`, `costPerSuccessfulTaskUsd`, `retryRate`, `failureRate`, `consistencyScore`, `toolCallSuccessRate`).

---

## 4. CI / CD Integration & Quality Gates

The existing GitHub Actions workflow (`.github/workflows/ci.yml`) enforces three blocking jobs:
1. **Static Quality (`ubuntu-latest`):** `npm run typecheck`, `npm run lint`, `node scripts/audit-deps.mjs`.
2. **Linux Test & Build (`ubuntu-latest`):** Full cross-platform test suite + `npm run build`.
3. **Windows Test & Build (`windows-latest`):** Full test suite including real PowerShell execution + Windows Credential Manager/path semantics + `npm run build`.

No test failures may be hidden behind synthetic skips or inflated timeouts. Live cloud tests remain explicitly opt-in and clearly labeled `BLOCKED_BY_CREDENTIALS` when credentials are not present.
