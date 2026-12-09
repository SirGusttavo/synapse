# SYNAPSE — Release & Publication Checklist

Complete every item before pushing a handoff/release branch or opening a Pull Request:

1. **Branch Safety:**
   - [x] Active branch is NOT `main` (`handoff/synapse-continuity-20261204`).
   - [x] Local `main` is unmodified and matches expected baseline (`13ca922`).
   - [x] Remote checked (`git fetch origin`, fast-forward push only — no force-push or history rewrite).
   - [x] Verified pre-change `git bundle` backup exists outside the repository (`C:\Users\user\Downloads\synapse-backups\pre-stage6.3-20261208\synapse-backup-20261208-170245.bundle`).
2. **Code Quality & Tests:**
   - [x] `npm run typecheck` passes (exit 0).
   - [x] `npm run lint` passes (0 errors, 0 warnings across 270 files).
   - [x] `npm test` passes completely (57/57 files, 189 passed | 1 opt-in live-Gemini skipped, 0 timeouts).
   - [x] `npm run build` passes (exit 0).
   - [x] `node scripts/audit-deps.mjs` reports 0 file cycles, 0 module cycles, 0 kernel outgoing imports (208 files scanned).
   - [ ] GitHub Actions CI passes across all matrix jobs (`static-quality`, `ubuntu-latest`, `windows-latest`) on the latest pushed HEAD.
3. **Security & Privacy:**
   - [x] All 8 Stage 6.3 P0 security blockers (`P0-1`..`P0-8`) remediated and proven by adversarial regression tests (`tests/security/stage6-3-p0-remediation.test.ts`).
   - [x] All 13 Stage 6.3 P1 architectural & governance issues (`P1-1`..`P1-13`) remediated and proven by integration tests (`tests/integration/stage6-3-p1-remediation.test.ts`).
   - [x] `allowPaidProviders` defaults to `false` and is enforced centrally in `AgentGateway` + `ProviderRouter`.
   - [x] `LocalApiServer` binds strictly to `127.0.0.1` with single-use `/auth/exchange` bootstrap authentication.
   - [x] Human-Only Approval, `ApprovalCenter.revalidateAndConsume()`, MCP non-HUMAN binding, Ledger CAS, Vault-HMAC Trust Store, and Ed25519 signing adversarial tests pass.
4. **Documentation & Continuity:**
   - [x] `docs/continuity/PROJECT_STATE.md`, `SESSION_HANDOFF.md`, `SECURITY_INVARIANTS.md`, `KNOWN_LIMITATIONS.md`, `TESTING_GUIDE.md`, and `RELEASE_CHECKLIST.md` updated to match verified code/metrics.
   - [x] Stage 6.3 audit, Phase 1, and Phase 2 reports recorded (`STAGE_6_3_ARCHITECTURAL_AUDIT.md`, `STAGE_6_3_PHASE_1_REPORT.md`, `STAGE_6_3_PHASE_2_REPORT.md`).
5. **Publication Governance:**
   - [ ] Push ONLY the dedicated handoff branch (`git push origin handoff/synapse-continuity-20261204`, fast-forward).
   - [x] NEVER force-push, NEVER push to `main`, NEVER auto-merge without human review.
