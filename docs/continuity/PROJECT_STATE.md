# SYNAPSE — Verified Project State

> **Authority Level 4:** Must match verified code, tests, and Git state. Updated whenever architecture, migrations, modules, or validation baselines change.

## 1. Repository & Git Baseline

- **Local Path:** `C:\Users\user\Downloads\synapse`
- **Remote (`origin`):** `https://github.com/SirGusttavo/synapse.git`
- **Base `main` HEAD (Stages 1–5, preserved untouched):** `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (58 commits ahead of `origin/main` at `5619d44`)
- **Stage 6.3 Published Continuity Branch:** `handoff/synapse-continuity-20261204` (`2c961d34fccab4be248dee6bfe691651f7554bdc`, CI Linux + Windows green)
- **Stage 6.4 Published Branch:** `handoff/synapse-stage6.4-20261209` (`81751cb883414aa47eef84f8101e83b99b2e1405`, GitHub Actions Run `48449097603` Linux + Windows green)
- **Stage 7 Published Branch (Preserved Untouched):** `handoff/synapse-stage7-ai-orchestration` (`6179db9a6771cac3c77c07dd9c55aebafae19854`, GitHub Actions Run `48902240301` Linux + Windows green)
- **Stage 7.2 Published Branch (Preserved Untouched):** `handoff/synapse-stage7.2-continuous-validation-20261211` (`26610d54e08895a304548d780d04412d15dbc1a7`, GitHub Actions Run `48905360013` Linux + Windows green)
- **Active Stage 7.3 Isolated Branch:** `handoff/synapse-stage7.3-real-provider-validation` (branched cleanly from `26610d5`; `main`, Stage 6.3, Stage 6.4, Stage 7, and Stage 7.2 branches untouched)
- **Verified Backups:**
  - Pre-Stage 6: `C:\Users\user\Downloads\synapse-backups\pre-stage6-20261204\synapse-pre-stage6.bundle`
  - Pre-Stage 6.2: `C:\Users\user\Downloads\synapse-backups\pre-stage6.2-20261204\`
  - Pre-Stage 6.3 Remediation: `C:\Users\user\Downloads\synapse-backups\pre-stage6.3-20261208\synapse-backup-20261208-170245.bundle`
  - Pre-Stage 6.4 Integration: `C:\Users\user\Downloads\synapse-backups\pre-stage6.4-20261209\synapse-pre-stage6.4-20261209.bundle`
  - Pre-Stage 7 AI Orchestration: `C:\Users\user\Downloads\synapse-backups\pre-stage7-20261210\synapse-pre-stage7-20261210.bundle` (`git bundle verify` PASS)
  - Pre-Stage 7.2 Continuous Validation: `C:\Users\user\Downloads\synapse-backups\pre-stage7.2-validation-20261211\synapse-pre-stage7.2-20261211.bundle` (`git bundle verify` PASS)
  - Pre-Stage 7.3 Real Provider Validation: `C:\Users\user\Downloads\synapse-backups\pre-stage7.3-20261211\synapse-pre-stage7.3-20261211.bundle` (`git bundle verify` PASS)

## 2. Runtime & Host Environment (Verified 2026-12-10)

| Component | Status | Details |
| --- | --- | --- |
| Node.js | Available | `v26.13.0` (`node:sqlite`, FTS5, native `fetch`, `WebSocket`, native `Ed25519` crypto) |
| npm | Available | `11.20.0` |
| Git | Available | `2.54.0.windows.1` |
| PowerShell | Available | Windows PowerShell `5.1` + PowerShell `7.7` (`pwsh`) |
| Python | Available | `Python 3.15` |
| Chrome / Edge | Available | Local browser binaries detected |
| Ollama | Not installed | Local LLM fallback/offline handling active |
| FFmpeg / FFprobe | Not installed | Audio pipeline degrades cleanly with actionable diagnostics |
| Whisper / faster-whisper | Not installed | Transcription degrades cleanly with actionable diagnostics |

## 3. Verified Architecture Metrics (Post-Stage 7.3 Real Provider Validation, Model Intelligence & Stage 8 Foundation)

- **Production Dependencies (`package.json`):** 4 (`@google/genai`, `commander`, `pino`, `zod`) — **0 new dependencies added in Stages 6 / 6.2 / 6.3 / 6.4 / 7 / 7.2 / 7.3**
- **Modules (`src/modules/`):** 36 acyclic modules (`validation` now wired into `SynapseRuntime`, Local API, and CLI via `ProviderValidationService` & `ModelBenchmarkEngine`; `ai-intelligence` upgraded with `ModelIntelligenceService` & safe `ModelRouter` historical priors; `multi-agent` upgraded with Stage 8.2 foundation `IntelligentAgentSelector` and post-review immutability lock)
- **SQLite Migrations (`src/storage/migrations/`):** `001`–`019` (append-only; Migration `019` adds `provider_compatibility_matrix`, `model_evaluation_history`, and `model_intelligence_insights`)
- **Provider Infrastructure & Validation:** Unified `IAgentProvider` contract across **6 provider adapters** (`gemini`, `openai`, `anthropic`, `meta`, `ollama`, `openai-compatible`), reserved internal vault key protection (`handoff.ed25519.*`, `handoff.truststore.*`), uniform HTTPS enforcement, Meta `-contributor` direct execution block, `TimeoutError -> TIMEOUT` normalization, and fail-closed `ProviderValidationService` (respects `allowPaidProviders`, requires explicit `optInLivePaid` + verifiable `maxCostUsd`, persists `provider_compatibility_matrix`).
- **Model Intelligence, History & Benchmarking:** Persistent `ModelIntelligenceService` (`model_evaluation_history`, parity-enforced `ModelPerformanceProfile`, automated trend/regression `ModelIntelligenceInsight`s), confidence-gated `ModelRouter` priors & recommendations (strictly post-security/privacy/budget gates), and upgraded `ModelBenchmarkEngine` (atomic in-flight token reservations, per-attempt TTFT & `tokensPerSecond`, dataset/benchmark versioning, auto-persistence into `ModelIntelligenceService`).
- **Agent System & Stage 8 Foundation:** `AgentRegistry` (6 specialized non-`HUMAN` profiles), `ControlledSharedContextBuilder` (fixed `## Relevant Project Memory` stripping & objective/title prompt-injection quarantine), `MultiAgentOrchestrator` (transitive post-review immutability lock, mid-flight `CANCELLED` status, graceful `dispose()` cancellation), and Stage 8.2 foundation `IntelligentAgentSelector` (read-only `ActorRegistry` scope verification, zero privilege elevation).
- **ToolRegistry:** 21 typed internal tools (`git.merge` elevated to `HUMAN_APPROVAL`)
- **MCP STDIO Server (`synapse mcp serve`):** 17 audited governed tools ([MCP_TOOLS_AUDIT.md](MCP_TOOLS_AUDIT.md)), 6 redacted continuity resources, 3 operational prompts
- **LocalApiServer & SSE:** Bound strictly to `127.0.0.1` (default port `4789`), 95+ governed REST/SSE routes (Stage 7.3 added `/api/ai/compatibility`, `/api/ai/providers/validate`, `/api/ai/intelligence/profiles`, `/api/ai/intelligence/insights`, `/api/ai/intelligence/recommend`, `/api/ai/agents/select`; uniform `HUMAN` gates on all cloud/credentialRef provider mutations) and all 32 `SynapseEventMap` events
- **CLI Commands:** Includes Stage 7.3 `synapse models compatibility|validate`, `synapse intelligence profiles|insights`
- **Architecture Audit (`node scripts/audit-deps.mjs`):** `filesScanned: 244`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []`

## 4. Latest Verification Baseline (2026-12-11 — Stage 7.3 Real Provider Validation & Stage 8 Foundation)

- `npm run typecheck`: PASS (`0` errors)
- `npm run lint`: PASS (`0` errors, `0` warnings)
- `node scripts/audit-deps.mjs`: PASS (`244` files, `0` file cycles, `0` module cycles, `0` kernel outgoing)
- `npm run build`: PASS
- Full Test Suite (`72/72` test files, `235` passed | `2` opt-in live-cloud skipped (`237` total), `0` failures): PASS
- Stage 7.3 & Stage 8 Documentation: [STAGE_7_3_INITIAL_AUDIT.md](../validation/STAGE_7_3_INITIAL_AUDIT.md), [STAGE_8_ARCHITECTURE.md](../STAGE_8_ARCHITECTURE.md), [STAGE_8_ROADMAP.md](../STAGE_8_ROADMAP.md), [STAGE_8_ACCEPTANCE_CRITERIA.md](../STAGE_8_ACCEPTANCE_CRITERIA.md), [ADR-021](../adr/ADR-021-real-provider-validation-model-intelligence-and-stage8-foundation.md)
