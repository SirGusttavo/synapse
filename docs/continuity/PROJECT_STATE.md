# SYNAPSE — Verified Project State

> **Authority Level 4:** Must match verified code, tests, and Git state. Updated whenever architecture, migrations, modules, or validation baselines change.

## 1. Repository & Git Baseline

- **Local Path:** `C:\Users\user\Downloads\synapse`
- **Remote (`origin`):** `https://github.com/SirGusttavo/synapse.git`
- **Base `main` HEAD (Stages 1–5, preserved untouched):** `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (58 commits ahead of `origin/main` at `5619d44`)
- **Active Stage 6 / 6.2 Branch:** `handoff/synapse-continuity-20261204` (branched from `13ca922`; `main` untouched)
- **Verified Backups:**
  - Pre-Stage 6: `C:\Users\user\Downloads\synapse-backups\pre-stage6-20261204\synapse-pre-stage6.bundle`
  - Pre-Stage 6.2: `C:\Users\user\Downloads\synapse-backups\pre-stage6.2-20261204\`

## 2. Runtime & Host Environment (Verified 2026-12-04)

| Component | Status | Details |
| --- | --- | --- |
| Node.js | Available | `v26.13.0` (`node:sqlite`, FTS5, native `fetch`, `WebSocket`, native `Ed25519` crypto) |
| npm | Available | `11.20.0` |
| Git | Available | `2.54.0.windows.1` |
| PowerShell | Available | Windows PowerShell `5.1.22621.4249` + PowerShell `7.7.0` (`pwsh`) |
| Python | Available | `Python 3.15.2` |
| Chrome / Edge | Available | Local browser binaries detected |
| Ollama | Not installed | Local LLM fallback/offline handling active |
| FFmpeg / FFprobe | Not installed | Audio pipeline degrades cleanly with actionable diagnostics |
| Whisper / faster-whisper | Not installed | Transcription degrades cleanly with actionable diagnostics |

## 3. Verified Architecture Metrics (Post-Stage 6.2)

- **Production Dependencies (`package.json`):** 4 (`@google/genai`, `commander`, `pino`, `zod`) — **0 new dependencies added in Stage 6 / 6.2**
- **Modules (`src/modules/`):** 32 acyclic modules (including `handoff-ledger`, `mcp-server`, `handoff-package` with native Ed25519 `HandoffSigningKeyManager`, and `obsidian-bridge`)
- **SQLite Migrations (`src/storage/migrations/`):** `001`–`016` (append-only; CAS optimistic concurrency added to Handoff Ledger without extra migration)
- **ToolRegistry:** 21 typed internal tools
- **MCP STDIO Server (`synapse mcp serve`):** 17 audited governed tools ([MCP_TOOLS_AUDIT.md](MCP_TOOLS_AUDIT.md)), 6 redacted continuity resources, 3 operational prompts; refuses `HUMAN` binding and rejects client identity injection
- **Handoff Packages:** Schema `v2.0.0` signed with native **Ed25519** (private keys stored exclusively in OS `CredentialVault`), replay protection, key rotation/revocation, and explicit `v1.0.0` legacy policy (`UNVERIFIED_LEGACY`)
- **LocalApiServer:** Bound strictly to `127.0.0.1` (default port `4789`), 66 REST/SSE routes
- **PowerShell Operational Suite:** 10 scripts + `README.md` under `scripts/powershell/`
- **GitHub Actions CI:** `.github/workflows/ci.yml` (`contents: read`, `static-quality` + `verify-matrix` on `ubuntu-latest` and `windows-latest`, `fail-fast: false`, `timeout-minutes: 20`)
- **Architecture Audit (`node scripts/audit-deps.mjs`):** `filesScanned: 208`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []`

## 4. Latest Verification Baseline (2026-12-04 — Stage 6.2)

- `npm run typecheck`: PASS (`8.53s`)
- `npm run lint`: PASS (`1.55s`, 268 files, 0 errors, 0 warnings)
- `node scripts/audit-deps.mjs`: PASS (`0.33s`, 208 files, 0 cycles, 0 kernel outgoing)
- `npm run build`: PASS (`16.16s`)
- `npm test` (Windows local): PASS (`110.67s`, **55/55 test files**, **175 passed | 1 opt-in live-Gemini skipped (176)**)
- Internal Markdown links (`AGENTS.md` + `docs/continuity/*.md`): PASS (15 files, 0 broken links)
- Secret scan (`origin/main..HEAD`): PASS (0 non-test secret findings, 0 tracked sensitive files)
