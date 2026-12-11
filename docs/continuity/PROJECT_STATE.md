# SYNAPSE — Verified Project State

> **Authority Level 4:** Must match verified code, tests, and Git state. Updated whenever architecture, migrations, modules, or validation baselines change.

## 1. Repository & Git Baseline

- **Local Path:** `C:\Users\user\Downloads\synapse`
- **Remote (`origin`):** `https://github.com/SirGusttavo/synapse.git`
- **Base `main` HEAD (Stages 1–5, preserved untouched):** `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (58 commits ahead of `origin/main` at `5619d44`)
- **Stage 6.3 Published Continuity Branch:** `handoff/synapse-continuity-20261204` (`2c961d34fccab4be248dee6bfe691651f7554bdc`, CI Linux + Windows green)
- **Stage 6.4 Published Branch:** `handoff/synapse-stage6.4-20261209` (`81751cb883414aa47eef84f8101e83b99b2e1405`, GitHub Actions Run `48449097603` Linux + Windows green)
- **Stage 7 Base Branch (Local, Unpushed, Preserved Untouched):** `handoff/synapse-stage7-ai-orchestration` (`6179db9a6771cac3c77c07dd9c55aebafae19854`)
- **Active Stage 7.2 Isolated Branch (Local, Unpushed per Scope Control):** `handoff/synapse-stage7.2-continuous-validation-20261211` (branched cleanly from `6179db9`; `main`, Stage 6.3, Stage 6.4, and Stage 7 branches untouched)
- **Verified Backups:**
  - Pre-Stage 6: `C:\Users\user\Downloads\synapse-backups\pre-stage6-20261204\synapse-pre-stage6.bundle`
  - Pre-Stage 6.2: `C:\Users\user\Downloads\synapse-backups\pre-stage6.2-20261204\`
  - Pre-Stage 6.3 Remediation: `C:\Users\user\Downloads\synapse-backups\pre-stage6.3-20261208\synapse-backup-20261208-170245.bundle`
  - Pre-Stage 6.4 Integration: `C:\Users\user\Downloads\synapse-backups\pre-stage6.4-20261209\synapse-pre-stage6.4-20261209.bundle`
  - Pre-Stage 7 AI Orchestration: `C:\Users\user\Downloads\synapse-backups\pre-stage7-20261210\synapse-pre-stage7-20261210.bundle` (`git bundle verify` PASS)
  - Pre-Stage 7.2 Continuous Validation: `C:\Users\user\Downloads\synapse-backups\pre-stage7.2-20261211\synapse-pre-stage7.2-20261211.bundle` (`git bundle verify` PASS)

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

## 3. Verified Architecture Metrics (Post-Stage 7.2 Continuous Validation & Meta Model API)

- **Production Dependencies (`package.json`):** 4 (`@google/genai`, `commander`, `pino`, `zod`) — **0 new dependencies added in Stages 6 / 6.2 / 6.3 / 6.4 / 7 / 7.2**
- **Modules (`src/modules/`):** 36 acyclic modules (Stage 7.2 added `validation` for `ModelBenchmarkEngine` and standardized 6-category benchmark suites, and added independent `MetaProvider` to `agent-gateway`)
- **SQLite Migrations (`src/storage/migrations/`):** `001`–`018` (append-only; Migration `018` adds `model_catalog`, `ai_execution_accounting`, `agent_profiles`, `orchestration_runs`, `orchestration_checkpoints`, and `orchestration_handoffs`)
- **Provider Infrastructure:** Unified `IAgentProvider` contract across **6 provider adapters** — **Google Gemini**, **OpenAI**, **Anthropic**, **Meta Model API (`https://api.meta.ai/v1`)**, **Ollama**, and **OpenAI-Compatible** — with Vault-first `ProviderCredentialResolver`, `Retry-After` normalization, jittered backoff, streaming, request cancellation, `ProviderRegistry` cooldowns, and privacy-safe Meta `-contributor` opt-out (`enabled: false` by default).
- **Model Intelligence, Resource Accounting & Benchmarking:** Persistent `ModelCatalog` (`ModelRegistry`, including verified Meta public models `muse-wonder-1.0`, `muse-spark-1.3`, `muse-ember-1.1` with honest `pricing.verified: false` default), `ModelHealthTracker`, `ModelSelector`, 9-mode deterministic `ModelRouter`, `ModelFallbackEngine`, `AiResourceAccountingService`, unified `AiExecutionEngine`, and `ModelBenchmarkEngine` (6 categories, anti-self-evaluation, hard stop limits, structured Markdown/JSON reporting).
- **Agent System & Multi-Agent Orchestration:** `AgentRegistry` with 6 specialized operational profiles (`Architect`, `Developer`, `Researcher`, `Analyst`, `Reviewer`, `Coordinator`) bound to server-verified non-HUMAN `ActorPrincipal`s; `ControlledSharedContextBuilder` (redaction + `PromptInjectionGuard` quarantine); `GovernedAgentRuntime`; and `MultiAgentOrchestrator` stress-validated across all 5 strategies (`SEQUENTIAL`, `PARALLEL`, `HIERARCHICAL`, `REVIEW_BASED`, `CONSENSUS`) and 2/3/5/10 agents.
- **ToolRegistry:** 21 typed internal tools (`git.merge` elevated to `HUMAN_APPROVAL`)
- **MCP STDIO Server (`synapse mcp serve`):** 17 audited governed tools ([MCP_TOOLS_AUDIT.md](MCP_TOOLS_AUDIT.md)), 6 redacted continuity resources, 3 operational prompts
- **LocalApiServer & SSE:** Bound strictly to `127.0.0.1` (default port `4789`), 89+ governed REST/SSE routes (including Stage 7 `/api/ai/providers/health`, `/api/ai/models`, `/api/ai/models/route`, `/api/ai/usage`, `/api/ai/agents`, `/api/ai/orchestrations/*`) and all 32 `SynapseEventMap` events (including `ai:routed`, `ai:executed`, `orchestration:updated`, `orchestration:handoff`)
- **CLI Commands:** Includes Stage 7 `synapse models list|route`, `synapse agents list`, `synapse orchestrate run|list|show|cancel|recover`
- **Architecture Audit (`node scripts/audit-deps.mjs`):** `filesScanned: 238`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []`

## 4. Latest Verification Baseline (2026-12-11 — Stage 7.2 Continuous Validation & Meta Model API)

- `npm run typecheck`: PASS (`0` errors)
- `npm run lint`: PASS (`313` files, `0` errors, `0` warnings)
- `node scripts/audit-deps.mjs`: PASS (`238` files, `0` file cycles, `0` module cycles, `0` kernel outgoing)
- `npm run build`: PASS
- Full Test Suite (`70/70` test files, `228` passed | `2` opt-in live-cloud skipped (`230` total), `0` failures): PASS (bounded-worker execution on Windows prevents concurrent child-process spawn starvation)
- Stage 7 & 7.2 Documentation: [STAGE_7_AI_INTELLIGENCE_AND_ORCHESTRATION.md](../STAGE_7_AI_INTELLIGENCE_AND_ORCHESTRATION.md), [ADR-019](../adr/ADR-019-stage7-ai-intelligence-and-multi-agent-orchestration.md), [ADR-020](../adr/ADR-020-meta-model-api-and-continuous-validation.md), and `docs/validation/*.md` (8 reports)
