# SYNAPSE — Release & Publication Checklist

Complete every item before pushing a handoff/release branch or opening a Pull Request:

1. **Branch Safety:**
   - [ ] Active branch is NOT `main` (e.g., `handoff/synapse-continuity-YYYYMMDD`).
   - [ ] Local `main` is unmodified and matches expected baseline.
   - [ ] Remote checked (`git fetch origin`, no conflicting remote branch overwrite).
   - [ ] Verified pre-change `git bundle` backup exists outside the repository.
2. **Code Quality & Tests:**
   - [ ] `npm run typecheck` passes (exit 0).
   - [ ] `npm run lint` passes (0 errors, 0 warnings).
   - [ ] `npm test` passes completely (with timeout >= 180s; any skipped tests justified).
   - [ ] `npm run build` passes (exit 0).
   - [ ] `node scripts/audit-deps.mjs` reports 0 file cycles, 0 module cycles, 0 kernel outgoing imports.
   - [ ] GitHub Actions CI passes across all matrix jobs (`static-quality`, `ubuntu-latest`, `windows-latest`).
3. **Security & Privacy:**
   - [ ] Secret scan across all unpublished commits (`origin/main..HEAD`) reports 0 real credentials, tokens, PEM keys, or tracked `.env`/`.db` files.
   - [ ] `allowPaidProviders` defaults to `false`.
   - [ ] `LocalApiServer` binds strictly to `127.0.0.1`.
   - [ ] Human-Only Approval, MCP non-HUMAN binding, Ledger CAS, and Ed25519 signing adversarial tests pass.
4. **Documentation & Continuity:**
   - [ ] `AGENTS.md` and `docs/continuity/PROJECT_STATE.md` match current code/metrics.
   - [ ] `docs/continuity/SESSION_HANDOFF.md` updated with latest commits, test counts, and next steps.
   - [ ] New ADRs added to `docs/adr/` and indexed in `docs/continuity/DECISION_LOG.md`.
   - [ ] Internal markdown links verified.
5. **Publication Governance:**
   - [ ] Push ONLY the dedicated handoff branch (`git push -u origin <branch>`).
   - [ ] NEVER force-push, NEVER push to `main`, NEVER auto-merge without human review.
