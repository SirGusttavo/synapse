# SYNAPSE — Verified Project State

> **Authority Level 4:** Must match verified code, tests, and Git state. Updated whenever architecture, migrations, modules, or validation baselines change.

## 1. Repository & Git Baseline

- **Local Path:** `C:\Users\user\Downloads\synapse`
- **Remote (`origin`):** `https://github.com/SirGusttavo/synapse.git`
- **Base `main` HEAD (Stages 1–5, preserved untouched):** `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (58 commits ahead of `origin/main` at `5619d44`)
- **Active Stage 6 Branch:** `handoff/synapse-continuity-20261204` (branched from `13ca922`; `main` untouched)
- **Verified Pre-Stage 6 Backup:** `C:\Users\user\Downloads\synapse-backups\pre-stage6-20261204\synapse-pre-stage6.bundle` (`git bundle verify` PASS, with SHA-256 manifest)

## 2. Runtime & Host Environment (Verified 2026-12-04)

| Component | Status | Details |
| --- | --- | --- |
| Node.js | Available | `v26.13.0` (`node:sqlite`, FTS5, native `fetch`, `WebSocket`) |
| npm | Available | `11.20.0` |
| Git | Available | `2.54.0.windows.1` |
| PowerShell | Available | Windows PowerShell `5.1.22621.4249` + PowerShell `7.7.0` (`pwsh`) |
| Python | Available | `Python 3.15.2` |
| Chrome / Edge | Available | Local browser binaries detected |
| Ollama | Not installed | Local LLM fallback/offline handling active |
| FFmpeg / FFprobe | Not installed | Audio pipeline degrades cleanly with actionable diagnostics |
| Whisper / faster-whisper | Not installed | Transcription degrades cleanly with actionable diagnostics |

## 3. Verified Architecture Metrics (Post-Stage 6)

- **Production Dependencies (`package.json`):** 4 (`@google/genai`, `commander`, `pino`, `zod`) — **0 new dependencies added in Stage 6**
- **Modules (`src/modules/`):** 32 acyclic modules (28 Stages 1–5 + 4 Stage 6: `handoff-ledger`, `mcp-server`, `handoff-package`, `obsidian-bridge`)
- **SQLite Migrations (`src/storage/migrations/`):** `001`–`016` (Migration `016`: `agent_principals`, `approval_governance`, `agent_work_orders`, `agent_run_receipts`, `agent_review_verdicts`, `agent_handoff_transitions`)
- **ToolRegistry:** 21 typed internal tools
- **MCP STDIO Server (`synapse mcp serve`):** 17 governed tools (13 read + 3 WorkOrder ledger + allowlisted shell-free `synapse.verify.run`), 6 redacted continuity resources, 3 operational prompts
- **LocalApiServer:** Bound strictly to `127.0.0.1` (default port `4789`), 66 REST/SSE routes
- **PowerShell Operational Suite:** 10 scripts + `README.md` under `scripts/powershell/` (Windows PowerShell 5.1 & PowerShell 7 compatible, `-WhatIf`/`-Confirm`, zero elevation)
- **GitHub Actions CI:** `.github/workflows/ci.yml` (`contents: read`, Node 22, `timeout-minutes: 15`)
- **Architecture Audit (`node scripts/audit-deps.mjs`):** `filesScanned: 207`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []`

## 4. Delivered Stages Overview

| Stage | Scope | Status |
| --- | --- | --- |
| Stage 1 | Kernel, Config, SQLite storage, PolicyEngine, WorkspaceGuard, Shell/File/Git/Task/Audit, AgentLoop | Verified |
| Stage 2 | ProjectRegistry, WorkRepository, Deterministic Planner, MemoryStore, ContextBridge, WorkEngine, Recovery | Verified |
| Stage 3 | ApprovalCenter, CommandAnalyzer, CredentialVault, Ollama/OpenAI-compatible providers, LocalApiServer, Workspace UI | Verified |
| Stage 4 | SynapseDaemon, PersistentScheduler, ProcessLeaseManager, AutonomyPolicyEngine, Research/Knowledge/Learning/Briefing/Radar | Verified |
| Stage 5 | ProviderRouter, Local LLM streaming, Audiovisual/Whisper pipeline, Hybrid Semantic Search, Computer Use, Windows Startup, Diagnostics | Verified |
| Stage 6 | Documental Continuity, Agent Identity & Human-Only Approval, Handoff Ledger, Local MCP STDIO Server, ChatGPT Handoff Package, Obsidian Bridge, PowerShell Ops, GitHub CI & Handoff Branch | Implemented & Verified on `handoff/synapse-continuity-20261204` |

## 5. Latest Verification Baseline (2026-12-04)

- `npm run typecheck`: PASS (`7.31s`)
- `npm run lint`: PASS (`1.17s`, 264 files, 0 errors, 0 warnings)
- `node scripts/audit-deps.mjs`: PASS (`0.17s`, 207 files, 0 cycles, 0 kernel outgoing)
- `npm run build`: PASS (`11.16s`)
- `npm test`: PASS (`98.13s`, **52/52 test files**, **165 passed | 1 opt-in live-Gemini test skipped (166)**)
- Internal Markdown links (`AGENTS.md` + `docs/continuity/*.md`): PASS (14 files, 0 broken links)
- Secret scan (`origin/main..HEAD`): PASS (0 non-test secret findings, 0 tracked sensitive files)
