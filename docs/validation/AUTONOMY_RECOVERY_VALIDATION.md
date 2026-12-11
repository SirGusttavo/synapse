# SYNAPSE — Autonomy, Recovery & Long-Horizon Validation Report

> **Date:** 2026-12-11
> **Branch:** `handoff/synapse-stage7.2-continuous-validation-20261211`
> **Verification Evidence:**
> - [`tests/security/autonomy-recovery-security-validation.test.ts`](../../tests/security/autonomy-recovery-security-validation.test.ts)
> - [`tests/e2e/long-horizon-agent-eval.test.ts`](../../tests/e2e/long-horizon-agent-eval.test.ts)
> - [`tests/integration/multi-agent-stress.test.ts`](../../tests/integration/multi-agent-stress.test.ts)

---

## 1. Executive Summary

This report documents the empirical validation of SYNAPSE's autonomy policies, approval lifecycle, crash/restart recovery, idempotency guarantees, and long-horizon multi-phase agent workflows. All autonomy gates, expiration checks, single-use approval nonces, revocation rules, and review-before-closure invariants are enforced server-side in SQLite-backed transactional stores and verified by automated suites.

---

## 2. Autonomy Policy Levels (`AutonomyPolicyEngine`)

| Autonomy Level | Governed Behavior | Verified Outcome | Status |
| --- | --- | --- | --- |
| `MANUAL` | Blocks autonomous execution; requires explicit human initiation | Denied automated execution for mutating/scheduled work | **VERIFIED** |
| `ASSISTED` | Allows read-only / research / briefing analysis; requires approval for mutations | Permitted research & briefing; gated file/git mutations | **VERIFIED** |
| `SUPERVISED_AUTONOMOUS` | Allows bounded low-risk autonomous actions within quotas; enforces `HUMAN` approval for `HIGH`/`CRITICAL` | Enforced risk-tier gates and human approval boundary | **VERIFIED** |
| `RESTRICTED_AUTONOMOUS` | Strictly scoped to allowlisted low-risk operations; denies elevated or external side effects | Fail-closed denial on out-of-scope actions | **VERIFIED** |

**Evidence:** `tests/security/autonomy-recovery-security-validation.test.ts` exercises all 4 levels against `AutonomyPolicyEngine` alongside `WorkEngine` and `PolicyEngine`.

---

## 3. Approval Lifecycle & Replay Protection (`ApprovalCenter`)

| Scenario | Mechanism Under Test | Observed Behavior | Status |
| --- | --- | --- | --- |
| **Expired Approval Rejection** | `ApprovalCenter.revalidateAndConsume()` | Rejects expired approval tokens even if previously approved | **VERIFIED** |
| **Single-Use Nonce / Replay Protection** | `ApprovalCenter.revalidateAndConsume()` | First consumption succeeds atomically; second attempt with the same `approvalId` is rejected as already consumed | **VERIFIED** |
| **Self-Approval Prevention** | `ApprovalCenter.decide()` | Throws `WorkError("Self-approval denied...")` when requester attempts to approve own request | **VERIFIED** |
| **HUMAN-Only Approval on HIGH/CRITICAL** | `ApprovalCenter.decide()` + `ActorRegistry` | Non-`HUMAN` actors (`AGENT`, `AUTOMATION`, `EXTERNAL_TOOL`) are rejected on `HIGH`/`CRITICAL` approval decisions | **VERIFIED** |
| **Foreign-Key Integrity** | SQLite `work_approvals.work_id -> work_items.id` | Orphaned approvals without a valid persisted `WorkItem` are rejected at the database layer | **VERIFIED** |

---

## 4. Crash, Restart & Idempotency Recovery

| Recovery Scenario | Modules Verified | Observed Behavior | Status |
| --- | --- | --- | --- |
| **Simulated Crash & Restart Mid-Workflow** | `SynapseRuntime`, `WorkEngine`, `WorkRecoveryService`, `HandoffLedgerService`, `MultiAgentOrchestrator` | Persisted `WorkOrder`, `WorkItem`s, `RunReceipt`s, and checkpoints survive full runtime close and fresh `SynapseRuntime` reopen against the same SQLite DB | **VERIFIED** |
| **Duplicate RunReceipt / Replay Idempotency** | `HandoffLedgerService` | Duplicate receipt submissions and stale state transitions are rejected deterministically without corrupting ledger history | **VERIFIED** |
| **Closure-Without-Review Block** | `HandoffLedgerService` + `WorkOrderOrchestrator` | Attempt to close a `WorkOrder` without an independent `ReviewVerdict` (`APPROVED`) is rejected | **VERIFIED** |
| **Self-Review Block** | `HandoffLedgerService` | Submitting a `ReviewVerdict` authored by the same actor who executed the work is denied | **VERIFIED** |
| **Permission & Actor Revocation** | `ActorRegistry` | Revoked actors are rejected immediately on subsequent transitions, handoffs, and MCP requests | **VERIFIED** |
| **Provider Circuit Breaker & Recovery** | `ProviderRegistry` + `MultiAgentOrchestrator` | 3 consecutive timeouts trip provider health to `UNAVAILABLE`; subsequent health restoration / fallback routing recovers execution cleanly | **VERIFIED** |

---

## 5. Long-Horizon Agent Evaluations (`tests/e2e/long-horizon-agent-eval.test.ts`)

Two end-to-end multi-phase scenarios validate continuous execution over multi-step horizons:

### 5.1 Scenario A — Multi-Phase Technical Report Across Simulated Crash/Restart
1. **Phase 1 (Planning & Execution):** Creates a project, `WorkOrder`, and multi-agent plan (Coordinator -> Researcher -> Analyst) that persists intermediate findings into `MemoryStore` and `HandoffLedger`.
2. **Simulated Crash:** Closes the initial `SynapseRuntime` instance completely.
3. **Phase 2 (Recovery & Independent Review):** Reopens a brand-new `SynapseRuntime` against the same SQLite database, recovers the persisted `WorkOrder` and memory provenance, runs an independent Reviewer agent, detects an intentional gap (`CHANGES_REQUESTED`), executes a remediation iteration, passes independent review (`APPROVED`), and closes the `WorkOrder`.

### 5.2 Scenario B — Governed Code Refactoring with Human Approval Gate
1. Plans a `HIGH`-risk refactoring workflow via `WorkOrderOrchestrator` and `WorkEngine`.
2. Verifies automatic pause at the `HIGH`-risk governance boundary (`AWAITING_APPROVAL`), blocking agent self-approval.
3. Accepts a server-verified `HUMAN` principal approval, consumes the single-use approval token via `revalidateAndConsume()`, completes execution and independent review, and records immutable audit trail entries.

---

## 6. Residual Risks & External Dependencies

- **OS Reboot / Windows Task Scheduler:** Live reboot persistence via Windows Scheduled Tasks / `SynapseDaemon` startup registration is implemented (`WindowsAutostartService`), but live OS-reboot verification requires an interactive Windows session (`IMPLEMENTED BUT NOT VERIFIED IN REAL ENVIRONMENT`).
- **Live Cloud Provider Outages:** Circuit breaker and fallback recovery were validated deterministically with local mock HTTP servers simulating timeouts and HTTP 429/503 responses; live cloud outage behavior depends on provider credentials (`BLOCKED_BY_CREDENTIALS`).
