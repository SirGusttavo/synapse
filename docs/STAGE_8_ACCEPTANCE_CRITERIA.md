# SYNAPSE — Stage 8 Acceptance Criteria & Test Strategy

> **Status:** `PLANNED` (Specification for Stage 8 sign-off; not yet executed)
> **Date:** 2026-12-11
> **Related Documents:** [STAGE_8_ARCHITECTURE.md](STAGE_8_ARCHITECTURE.md), [STAGE_8_ROADMAP.md](STAGE_8_ROADMAP.md)

---

## 1. Functional Acceptance Criteria

### AC-8.1 — Dynamic Task Decomposition
- [ ] Complex multi-deliverable objectives produce a Zod-validated DAG with explicit dependencies, deliverables, risk levels, and token/cost estimates.
- [ ] Malformed, cyclic, over-depth, or policy-violating LLM DAGs are rejected fail-closed and fall back deterministically to Stage 7 templates without crashing or silently executing.
- [ ] Replanning after a partial failure re-runs full DAG, risk, budget, and approval checks and halts cleanly after `maxReplanAttempts`.

### AC-8.2 — Intelligent Agent Assignment
- [ ] `MultiAgentOrchestrator` selects agents dynamically via `IntelligentAgentSelector` using role, capabilities, verified `ActorRegistry` scopes, model availability, and `ModelIntelligenceService` history.
- [ ] Revoked, paused, scope-missing, or `HUMAN`-bound principals are deterministically disqualified and logged.
- [ ] No agent can acquire additional capabilities, scopes, or elevated risk clearances during assignment.

### AC-8.3 — Advanced Multi-Agent Collaboration
- [ ] Post-review consolidation immutability holds under all built-in and dynamically decomposed DAGs: no post-review node can alter `finalSummary` under `reviewApproved: true`.
- [ ] A `CHANGES_REQUESTED` verdict triggers a bounded revision + independent re-review cycle and halts at `maxReviewCycles = 3` (escalating to human review).
- [ ] `GovernedAgentRuntime` executes only tools permitted by `PolicyEngine` + `WorkspaceGuard` + `ActorRegistry` capabilities and strictly enforces `maxToolCalls`.
- [ ] Under `continueOnPartialFailure: true`, downstream agents receive explicit metadata describing failed upstream dependencies.

### AC-8.4 — Adaptive Orchestration & Concurrency
- [ ] `AdaptiveStrategySelector` chooses single-agent vs multi-agent strategy deterministically from complexity, risk, and history, emitting an auditable rationale on every run.
- [ ] Worker-pool execution respects `AiResourceAccountingService` concurrency slots via bounded FIFO backpressure with `AbortSignal` support (zero spurious `ResourceLimitError` failures when `maxConcurrentAgents` exceeds concurrency limits).
- [ ] Linked `WorkItem` and `WorkOrder` states stay transactional and consistent across completion, cancellation, failure, and crash/restart recovery.

### AC-8.5 — Governance, Privacy & Financial Safety
- [ ] `allowPaidProviders: false` default remains enforced across all planning, decomposition, tool execution, and validation paths.
- [ ] `PRIVACY_FIRST` never routes to remote/cloud models regardless of historical benchmark scores.
- [ ] Every API/CLI mutation (including denials and failures) writes a redacted, append-only `AuditService` record.
- [ ] All secrets remain confined to OS `CredentialVault` with reserved internal key protection (`handoff.ed25519.*`, `handoff.truststore.*`).

---

## 2. Mandatory Stage 8 Test Strategy

| Test Tier | Required Coverage |
| --- | --- |
| **Unit** | `LlmTaskDecompositionStrategy` schema/fallback validation; `AdaptiveStrategySelector` decision matrix; worker-pool backpressure queue with abort & timeout |
| **Integration** | Full decomposition -> dynamic assignment -> governed tool execution -> review/rework -> `WorkOrderOrchestrator` closure across SQLite restart; unified `ProviderRouter`/`ModelRouter` telemetry parity |
| **Concurrency & Stress** | 10-agent dynamic DAGs + 3 simultaneous orchestration runs sharing a 4-slot accounting pool; concurrent cancellation during active rework without post-close SQLite errors |
| **Adversarial Security** | LLM decomposition attempting to remove `REVIEWER` node or downgrade `HIGH` risk; prompt injection in rework feedback; tool-call privilege escalation; post-review artifact tampering; unpriced paid call under USD budget |
| **Multi-OS CI** | `typecheck`, `lint` (0 warnings), `audit:deps` (0 cycles, 0 kernel outgoing), `build`, and full test suite green on both `ubuntu-latest` and `windows-latest` |

---

## 3. Release Sign-Off Gate

Stage 8 may be declared `IMPLEMENTED AND VERIFIED` only when:
1. All AC-8.1 through AC-8.5 criteria are backed by passing automated tests (zero synthetic skips).
2. Zero P0 or P1 security/governance regressions exist.
3. Both Linux and Windows GitHub Actions jobs pass cleanly on the Stage 8 handoff branch.
4. `PROJECT_STATE.md`, `SESSION_HANDOFF.md`, `ARCHITECTURE_MAP.md`, `DECISION_LOG.md`, and `KNOWN_LIMITATIONS.md` reflect the verified implementation.
