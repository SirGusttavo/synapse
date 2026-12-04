# SYNAPSE — Development Protocol

## 1. Multi-Agent Division of Responsibility

| Role | Actor Kind | Primary Responsibilities | Prohibited Actions |
| --- | --- | --- | --- |
| Human Owner | `HUMAN` | Strategy, `HIGH`/`CRITICAL` approvals, GitHub merge, external credentials, production config | — |
| ChatGPT | `REVIEWER_AGENT` | Architecture analysis, WorkOrder drafting, independent review verdicts, risk critique | Direct file writes, unapproved execution, approving `HIGH`/`CRITICAL` actions |
| Antigravity | `IMPLEMENTER_AGENT` | Engineering, refactoring, tests, audits, documentation, local verification, branch prep | Pushing to `main`, force-push, self-approving or approving `HIGH`/`CRITICAL` actions |
| SYNAPSE Core | `SYSTEM_DAEMON` | State persistence, policy enforcement, audit trail, MCP governance, verification runner | Bypassing human approval gates |

## 2. WorkOrder Lifecycle

1. **Draft / Open:** ChatGPT or Human creates a structured `WorkOrder` (objective, scope, constraints, acceptance criteria, risk level, requested capabilities).
2. **Assignment:** SYNAPSE persists the `WorkOrder` in the Handoff Ledger (`OPEN` → `ASSIGNED` → `IN_PROGRESS`) with a `correlationId` and optional `parentOrderId`.
3. **Implementation:** Implementer agent (Antigravity) executes work and records a `RunReceipt` (branch, start/end commits, changed files, commands, tests, results, duration, evidence).
4. **Verification Gate:** `WorkOrder` transitions to `IN_REVIEW` with verifiable evidence (`typecheck`, `lint`, `test`, `build`).
5. **Review:** Reviewer agent (ChatGPT or independent reviewer) records a `ReviewVerdict` (`APPROVED`, `CHANGES_REQUESTED`, or `REJECTED`).
6. **Circuit Breaker:** If review cycles exceed `maxReviewCycles` (default `3`), the ledger automatically transitions the `WorkOrder` to `ESCALATED_TO_HUMAN` to prevent infinite loops.
7. **Closure:** Transition to `CLOSED` requires verifiable closure criteria (at least one recorded `RunReceipt` with passing checks AND an `APPROVED` `ReviewVerdict` from an actor distinct from the implementer). An agent message alone cannot close a `WorkOrder`.

## 3. Session Start Checklist

1. Read `AGENTS.md` and `docs/continuity/README.md`.
2. Read `PROJECT_STATE.md` and `SESSION_HANDOFF.md`.
3. Check `git status --short --branch` and `git log -n 5 --oneline`.
4. Confirm active branch is NOT `main` before editing.
5. Identify open Work Orders, risks, and environment limitations.

## 4. Implementation & Commit Hygiene

- Keep commits atomic, scoped by feature/phase, and use Conventional Commits (`feat(...)`, `fix(...)`, `docs(...)`, `test(...)`, `ci(...)`, `chore(...)`).
- Never mix unrelated changes into a single commit.
- Run `npm run format` (`biome format --write .`), `npm run lint`, and `npm run typecheck` before every commit.
- Run targeted tests during iteration and the full verification suite before pushing.

## 5. Session End Checklist

1. Run validation commands and record exact results (exit code, duration, test counts, skipped tests).
2. Update `docs/continuity/SESSION_HANDOFF.md` (and `PROJECT_STATE.md` if baseline metrics changed).
3. Update `docs/continuity/DECISION_LOG.md` if any ADR was added.
4. Confirm working tree is clean (`git status`) or explicitly document remaining changes.
