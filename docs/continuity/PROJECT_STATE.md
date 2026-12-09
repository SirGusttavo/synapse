# SYNAPSE — Verified Project State

> **Authority Level 4:** Must match verified code, tests, and Git state. Updated whenever architecture, migrations, modules, or validation baselines change.

## 1. Repository & Git Baseline

- **Local Path:** `C:\Users\user\Downloads\synapse`
- **Remote (`origin`):** `https://github.com/SirGusttavo/synapse.git`
- **Base `main` HEAD (Stages 1–5, preserved untouched):** `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (58 commits ahead of `origin/main` at `5619d44`)
- **Active Stage 6 / 6.2 / 6.3 Branch:** `handoff/synapse-continuity-20261204` (branched from `13ca922`; `main` untouched)
- **Verified Backups:**
  - Pre-Stage 6: `C:\Users\user\Downloads\synapse-backups\pre-stage6-20261204\synapse-pre-stage6.bundle`
  - Pre-Stage 6.2: `C:\Users\user\Downloads\synapse-backups\pre-stage6.2-20261204\`
  - Pre-Stage 6.3 Remediation: `C:\Users\user\Downloads\synapse-backups\pre-stage6.3-20261208\synapse-backup-20261208-170245.bundle` (`git bundle verify` PASS)

## 2. Runtime & Host Environment (Verified 2026-12-09)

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

## 3. Verified Architecture Metrics (Post-Stage 6.3 Remediation)

- **Production Dependencies (`package.json`):** 4 (`@google/genai`, `commander`, `pino`, `zod`) — **0 new dependencies added in Stage 6 / 6.2 / 6.3**
- **Modules (`src/modules/`):** 32 acyclic modules (including `handoff-ledger`, `mcp-server`, `handoff-package` with Vault-HMAC-protected Ed25519 trust store v2, and `obsidian-bridge`)
- **SQLite Migrations (`src/storage/migrations/`):** `001`–`016` (append-only; `SAVEPOINT` transactions via `SynapseDatabase.transaction()`, WAL passive checkpoint on close)
- **ToolRegistry:** 21 typed internal tools (`git.merge` elevated to `HUMAN_APPROVAL`)
- **MCP STDIO Server (`synapse mcp serve`):** 17 audited governed tools ([MCP_TOOLS_AUDIT.md](MCP_TOOLS_AUDIT.md)), 6 redacted continuity resources, 3 operational prompts; delegates `file.*`/`git.*` to central `FileManager`/`GitManager`, evaluates `PolicyEngine` (including `synapse.verify.run` scripts and `pre`/`post` lifecycle hooks), refuses `HUMAN` binding, and drains in-flight async responses on stdin EOF
- **Handoff Packages:** Schema `v2.0.0` signed with native **Ed25519** (private keys stored exclusively in OS `CredentialVault`, trust store integrity-protected via Vault-backed HMAC-SHA256, permanent key revocation with private key purge), fail-closed against unsigned `v1.0.0` downgrade by default
- **LocalApiServer:** Bound strictly to `127.0.0.1` (default port `4789`), 66 REST/SSE routes; single-use `/auth/exchange` bootstrap token flow (`GET /` returns `401` without `Set-Cookie` or `csrfToken`), server-side `ActorPrincipal` resolution, uniform mutation authorization + `AuditService` logging
- **Knowledge & Telemetry Integration:** `HybridKnowledgeSearch` wired directly into `ContextBridge` (`WorkEngine.planWork()`, `WorkEngine.runWork()`, `CommandAnalyzer.analyze()`) with strict project isolation and sensitive-path filtering; honest LLM token/cost telemetry (`KNOWN` / `PARTIAL_UNKNOWN` / `UNKNOWN`) fed into `ResourceManager`; `SynapseDaemon` `autonomyMode` synchronized with `PersistentScheduler`
- **PowerShell Operational Suite:** 10 scripts + `README.md` under `scripts/powershell/`
- **GitHub Actions CI:** `.github/workflows/ci.yml` (`contents: read`, `static-quality` + `verify-matrix` on `ubuntu-latest` and `windows-latest`, `fail-fast: false`, `timeout-minutes: 20`)
- **Architecture Audit (`node scripts/audit-deps.mjs`):** `filesScanned: 208`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []`

## 4. Latest Verification Baseline (2026-12-09 — Stage 6.3 Remediation)

- `npm run typecheck`: PASS (`0` errors)
- `npm run lint`: PASS (`270` files, `0` errors, `0` warnings)
- `node scripts/audit-deps.mjs`: PASS (`208` files, `0` file cycles, `0` module cycles, `0` kernel outgoing)
- `npm run build`: PASS
- `npm test` (Windows local): PASS (`111.77s`, **57/57 test files**, **189 passed | 1 opt-in live-Gemini skipped (190)**, `0` timeouts)
- Stage 6.3 Reports: [STAGE_6_3_ARCHITECTURAL_AUDIT.md](STAGE_6_3_ARCHITECTURAL_AUDIT.md), [STAGE_6_3_PHASE_1_REPORT.md](STAGE_6_3_PHASE_1_REPORT.md), [STAGE_6_3_PHASE_2_REPORT.md](STAGE_6_3_PHASE_2_REPORT.md)
