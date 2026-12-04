# SYNAPSE — Verified Project State

> **Authority Level 4:** Must match verified code, tests, and Git state. Updated whenever architecture, migrations, modules, or validation baselines change.

## 1. Repository & Git Baseline

- **Local Path:** `C:\Users\user\Downloads\synapse`
- **Remote (`origin`):** `https://github.com/SirGusttavo/synapse.git`
- **Base `main` HEAD (Stages 1–5):** `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (58 commits ahead of `origin/main` at `5619d44`)
- **Active Stage 6 Branch:** `handoff/synapse-continuity-20261204` (branched from `13ca922`; `main` untouched)
- **Verified Pre-Stage 6 Backup:** `C:\Users\user\Downloads\synapse-backups\pre-stage6-20261204\synapse-pre-stage6.bundle` (verified via `git bundle verify`, with SHA-256 manifest)

## 2. Runtime & Host Environment (Verified 2026-12-04)

| Component | Status | Details |
| --- | --- | --- |
| Node.js | Available | `v26.13.0` (`node:sqlite`, FTS5, native `fetch`, `WebSocket`) |
| npm | Available | `11.20.0` |
| Git | Available | `2.54.0.windows.1` |
| PowerShell | Available | `powershell.exe` (5.1) and `pwsh.exe` |
| Python | Available | `C:\Python315\python.exe` |
| Chrome / Edge | Available | Local browser binaries detected |
| Ollama | Not installed | Local LLM fallback/offline handling active |
| FFmpeg / FFprobe | Not installed | Audio pipeline degrades cleanly with actionable diagnostics |
| Whisper / faster-whisper | Not installed | Transcription degrades cleanly with actionable diagnostics |

## 3. Core Metrics (Pre-Stage 6 Baseline — Updated at Stage 6 Completion)

- **Production Dependencies (`package.json`):** 4 (`@google/genai`, `commander`, `pino`, `zod`)
- **Modules (`src/modules/`):** 28 (Stages 1–5) + Stage 6 additions (`handoff-ledger`, `mcp-server`, `handoff-package`, `obsidian-bridge`)
- **SQLite Migrations (`src/storage/migrations/`):** `001`–`015` (Stage 6 adds `016-stage6-handoff-ledger.ts`)
- **ToolRegistry:** 21 typed tools (Stages 1–5)
- **LocalApiServer:** Bound to `127.0.0.1` (default port `4789`), 66 REST/SSE routes + Stage 6 scoped read/propose routes
- **Architecture Audit:** `FILE_CYCLES: []`, `MODULE_CYCLES: []`, `KERNEL_OUTGOING: []`

## 4. Delivered Stages Overview

| Stage | Scope | Status |
| --- | --- | --- |
| Stage 1 | Kernel, Config, SQLite storage, PolicyEngine, WorkspaceGuard, Shell/File/Git/Task/Audit, AgentLoop | Completed & verified |
| Stage 2 | ProjectRegistry, WorkRepository, Deterministic Planner, MemoryStore, ContextBridge, WorkEngine, Recovery | Completed & verified |
| Stage 3 | ApprovalCenter, CommandAnalyzer, CredentialVault, Ollama/OpenAI-compatible providers, LocalApiServer, Workspace UI | Completed & verified |
| Stage 4 | SynapseDaemon, PersistentScheduler, ProcessLeaseManager, AutonomyPolicyEngine, Research/Knowledge/Learning/Briefing/Radar | Completed & verified |
| Stage 5 | ProviderRouter, Local LLM streaming, Audiovisual/Whisper pipeline, Hybrid Semantic Search, Computer Use, Windows Startup, Diagnostics | Completed & verified |
| Stage 6 | Documental Continuity, Agent Identity & Human-Only Approval, Handoff Ledger, Local MCP STDIO Server, ChatGPT Handoff Package, Obsidian Bridge, PowerShell Ops, GitHub CI & Handoff Branch | In progress on `handoff/synapse-continuity-20261204` |

## 5. Verification Baseline (Pre-Stage 6 at `13ca922`)

- `npm run typecheck`: PASS
- `npm run lint`: PASS (0 errors, 0 warnings)
- `npm run build`: PASS
- `npm test`: PASS (46/46 files, 149 passed, 1 opt-in live-Gemini test skipped, ~107.5s)
- Dependency/cycle audit: PASS (191 files, 0 cycles, 0 kernel outgoing imports)
