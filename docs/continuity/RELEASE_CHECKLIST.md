# SYNAPSE — Release & Publication Checklist

Complete every item before pushing a handoff/release branch or opening a Pull Request:

1. **Branch Safety:**
   - [x] Active branch is NOT `main` (`handoff/synapse-stage6.4-20261209`, branched from verified `handoff/synapse-continuity-20261204` at `2c961d3`).
   - [x] Local `main` is unmodified and matches expected baseline (`13ca922`).
   - [x] Verified pre-Stage 6.4 `git bundle` backup exists outside the repository (`C:\Users\user\Downloads\synapse-backups\pre-stage6.4-20261209\synapse-pre-stage6.4-20261209.bundle`).
2. **Code Quality & Tests:**
   - [x] `npm run typecheck` passes (exit 0).
   - [x] `npm run lint` passes (0 errors, 0 warnings across 276 files).
   - [x] `npm test` passes completely (58/58 files, 192 passed | 1 opt-in live-Gemini skipped, 97.79s, 0 timeouts).
   - [x] `npm run build` passes (exit 0).
   - [x] `node scripts/audit-deps.mjs` reports 0 file cycles, 0 module cycles, 0 kernel outgoing imports (213 files scanned).
   - [ ] GitHub Actions CI passes across all matrix jobs (`static-quality`, `ubuntu-latest`, `windows-latest`) after explicit push authorization.
3. **Security & Lifecycle Integrity:**
   - [x] All 8 Stage 6.3 P0 blockers (`P0-1`..`P0-8`) and 13 P1 items (`P1-1`..`P1-13`) remain green.
   - [x] Stage 6.4 `P1-14` integrated and proven across all 20 mandatory E2E scenarios (`tests/e2e/stage6-4-operational-integration.test.ts`).
   - [x] `allowPaidProviders` defaults to `false`; `LocalApiServer` binds strictly to `127.0.0.1`.
   - [x] Human-Only Approval, anti-self-review, project isolation (API + SSE), duplicate-run `409`, and restart recovery without task replay verified.
4. **Documentation & Continuity:**
   - [x] `PROJECT_STATE.md`, `SESSION_HANDOFF.md`, `SECURITY_INVARIANTS.md`, `KNOWN_LIMITATIONS.md`, `TESTING_GUIDE.md`, and `RELEASE_CHECKLIST.md` updated to match verified Stage 6.4 code/metrics.
   - [x] [STAGE_6_4_INTEGRATION_REPORT.md](STAGE_6_4_INTEGRATION_REPORT.md) created.
5. **Publication Governance:**
   - [ ] Awaiting explicit user authorization to push `handoff/synapse-stage6.4-20261209` (NO push executed yet).
   - [x] NEVER force-push, NEVER push to `main`, NEVER auto-merge without human review.
