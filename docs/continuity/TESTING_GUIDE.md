# SYNAPSE — Testing & Verification Guide

## 1. Standard Validation Commands

```powershell
npm run typecheck
npm run lint
npm run audit:deps
npm run test:unit
npm run test:integration
npm run test:security
npm run test:e2e
npx vitest run --maxWorkers=2
npm run build
```

> **Timeout, Windows Parallelism & Multi-OS CI Guidance:** The full Vitest suite runs **72 test files (235 passing + 2 opt-in live-cloud skipped = 237 total)** — covering SQLite migrations (`001`–`019`), 6 AI provider adapters (including `MetaProvider`), `ProviderValidationService`, `ModelIntelligenceService`, `ModelBenchmarkEngine`, `IntelligentAgentSelector`, Stage 7.3 P0/P1 security regressions, Multi-Agent Stress (5 strategies, 2–10 agents), Memory/Knowledge validation, Autonomy/Recovery & Adversarial Security suites, HTTP/SSE server, MCP STDIO child processes, Ed25519 crypto & HMAC trust store, and Long-Horizon E2E evaluations. On Windows, running all 72 files with unbounded worker concurrency can cause child-process spawn contention (`git`, `powershell`, `tsx`); use `npx vitest run --maxWorkers=2` (or run the explicit `test:unit`, `test:integration`, `test:security`, `test:e2e` tiers) without inflating test timeouts. GitHub Actions CI (`.github/workflows/ci.yml`) runs `static-quality` followed by `verify-matrix` across `ubuntu-latest` and `windows-latest` (`fail-fast: false`, `timeout-minutes: 20`).

## 2. Test Layers

| Directory | Purpose |
| --- | --- |
| `tests/unit/` | Fast isolated tests for kernel, storage migrations, repositories, planner, handoff ledger, handoff packages, and parsers |
| `tests/integration/` | Multi-module tests: SQLite persistence, LocalApiServer, MCP STDIO real child-process client, Obsidian Bridge temp vault, and Stage 6.3 P1 architectural remediation (`stage6-3-p1-remediation.test.ts`) |
| `tests/security/` | Adversarial security suites: redactor, workspace guard, prompt injection, self-approval, agent-to-agent approval, identity spoofing, replay, tampering, scope elevation, and Stage 6.3 P0 blocker regressions (`stage6-3-p0-remediation.test.ts`) |
| `tests/e2e/` | End-to-end multi-stage lifecycle and Stage 6 Ecosystem Scenarios A–F |

## 3. Running Targeted Suites

```powershell
npm run test:unit
npm run test:integration
npm run test:security
npm run test:e2e
npx vitest run tests/unit/meta-provider.test.ts
npx vitest run tests/integration/provider-compatibility-matrix.test.ts
npx vitest run tests/integration/benchmark-engine.test.ts
npx vitest run tests/integration/multi-agent-stress.test.ts
npx vitest run tests/integration/memory-knowledge-validation.test.ts
npx vitest run tests/security/autonomy-recovery-security-validation.test.ts
npx vitest run tests/e2e/long-horizon-agent-eval.test.ts
```

> **Opt-In Live Cloud Smoke Tests (Never Run Automatically):** Set `SYNAPSE_LIVE_GEMINI_TEST=1` (with `GEMINI_API_KEY`) or `SYNAPSE_LIVE_META_TEST=1` (with `META_MODEL_API_KEY`) only when explicitly authorizing live network calls and API spend.

## 4. Architecture & Hygiene Audits

- **Dependency & Cycle Audit:** `node scripts/audit-deps.mjs` — exits non-zero if any file cycle, module cycle, or `src/kernel/` outgoing import is detected.
- **Secret Scan:** Never commit real keys, `.env`, `.db`, `.pem`, or private tokens. Synthetic fixtures in `tests/security/` must use clearly fake values.
- **Skipped Tests Policy:** Only opt-in external/paid tests (e.g., live Gemini API calls) may be skipped by default; every skipped test must have an explicit reason recorded in verification reports.
