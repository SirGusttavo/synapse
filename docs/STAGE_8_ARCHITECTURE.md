# SYNAPSE — Stage 8 Architecture Specification
## Adaptive Multi-Agent Planning, Dynamic Assignment & Governed Collaboration

> **Status:** `PLANNED` (Specification & Stage 8.2 Foundation delivered in Stage 7.3; full Stage 8 runtime execution is NOT yet implemented)
> **Date:** 2026-12-11
> **Baseline Branch:** `handoff/synapse-stage7.3-real-provider-validation`
> **Related ADRs:** [ADR-019](adr/ADR-019-stage7-ai-intelligence-and-multi-agent-orchestration.md), [ADR-020](adr/ADR-020-meta-model-api-and-continuous-validation.md), [ADR-021](adr/ADR-021-real-provider-validation-model-intelligence-and-stage8-foundation.md)

---

## 1. Architectural Principle

> **AI plans and decides. SYNAPSE governs, executes, records, verifies, and delivers.**

Stage 8 evolves SYNAPSE's existing Stage 7 orchestration stack (`MultiAgentOrchestrator`, `AgentRegistry`, `GovernedAgentRuntime`, `ControlledSharedContextBuilder`, `ModelRouter`, `AiExecutionEngine`, `AiResourceAccountingService`) and Stage 7.3 intelligence stack (`ModelIntelligenceService`, `ProviderValidationService`, `IntelligentAgentSelector`) without rewriting or duplicating core authorities (`WorkEngine`, `PolicyEngine`, `ApprovalCenter`, `ActorRegistry`, `HandoffLedgerService`, `AuditService`).

---

## 2. Capability Inventory: Existing vs. Enhanced vs. Planned

| Capability | Current Status (Post-Stage 7.3) | Stage 8 Evolution |
| --- | --- | --- |
| **Provider Infrastructure (6 adapters) & Compatibility Matrix** | `IMPLEMENTED AND VERIFIED` (contract/mock; live cloud opt-in) | Consume verified compatibility capabilities during planning and routing |
| **Model Intelligence History, Profiles, Insights & Safe Router Priors** | `IMPLEMENTED AND VERIFIED` (Migration `019`, `ModelIntelligenceService`, `ModelRouter`) | Feed category profiles & latency/cost history into task decomposition & adaptive orchestration |
| **Intelligent Agent Assignment (`IntelligentAgentSelector`)** | `PARTIALLY IMPLEMENTED` (Stage 8.2 foundation implemented & tested; standalone API `/api/ai/agents/select`) | Wire as injectable `IAgentAssignmentStrategy` inside `MultiAgentOrchestrator` |
| **Post-Review Consolidation Immutability Lock** | `IMPLEMENTED AND VERIFIED` (Stage 7.3 P0-3 fix in `orchestrator.ts`) | Preserve strictly across all dynamic rework and replanning graphs |
| **Dynamic Task Decomposition (`ITaskDecompositionStrategy`)** | `NOT IMPLEMENTED` (`PLANNED`) | LLM-assisted DAG decomposition with deterministic fallback, pre-execution validation, and governed replanning |
| **Governed Tool Execution inside `GovernedAgentRuntime`** | `NOT IMPLEMENTED` (`PLANNED`) | Bind `PolicyEngine`, `WorkspaceGuard`, `ProjectExecutionScopeFactory`, and `maxToolCalls` enforcement |
| **Bounded Critique & Rework Cycles (`CHANGES_REQUESTED` -> Revision -> Re-review)** | `NOT IMPLEMENTED` (`PLANNED`) | Reuse `HandoffLedgerService` 3-cycle review circuit breaker for structured rework |
| **Adaptive Strategy Selection & Backpressure Worker Pool** | `NOT IMPLEMENTED` (`PLANNED`) | Auditable strategy selection (single-agent vs parallel vs hierarchical vs review-based) + slot-aware execution queue |
| **Unified Routing Plane (Stage 5 `ProviderRouter` -> Stage 7 `ModelRouter`)** | `NOT IMPLEMENTED` (`PLANNED`) | Converge Stage 5 callers onto `ModelRouter` + `AiExecutionEngine` |
| **Interactive Multi-Agent DAG & Intelligence Workspace UI** | `NOT IMPLEMENTED` (`PLANNED`) | Visual DAG inspection, live SSE progress, compatibility & benchmark dashboards |

---

## 3. Target Stage 8 Architecture Diagram

```mermaid
flowchart TD
    User["User / WorkOrder Objective"] --> Strategy["AdaptiveStrategySelector (Stage 8.4)"]
    History["ModelIntelligenceService (Stage 7.3)"] --> Strategy
    History --> Router["ModelRouter (Stage 7 + 7.3 Priors)"]
    History --> AgentSel["IntelligentAgentSelector (Stage 8.2)"]

    Strategy --> Decomp["ITaskDecompositionStrategy (Stage 8.1)"]
    Decomp --> DagGate["DAG, Cost, Risk & Policy Validator (Fail-Closed)"]
    DagGate -->|"Invalid / Offline"| Fallback["Deterministic 5-Strategy Fallback (Stage 7)"]
    DagGate -->|"Valid DAG"| Orch["MultiAgentOrchestrator (Worker Pool + Checkpoints)"]
    Fallback --> Orch

    Orch --> AgentSel
    AgentSel --> ActorReg["ActorRegistry (Server-Verified Non-HUMAN Scopes)"]
    Orch --> Approval["ApprovalCenter (HUMAN-Only HIGH/CRITICAL Gate)"]
    Orch --> Runtime["GovernedAgentRuntime + PolicyEngine + Tool Subset"]
    Runtime --> Context["ControlledSharedContextBuilder (Redactor + Injection Guard)"]
    Runtime --> Exec["AiExecutionEngine -> ProviderRegistry"]
    Exec --> Router
    Exec --> Acct["AiResourceAccountingService (Budgets, RPM, Concurrency)"]

    Orch --> Review["Independent REVIEWER_AGENT (Terminal Review Lock)"]
    Review -->|"CHANGES_REQUESTED (<= 3 cycles)"| Replan["Governed Rework Node"]
    Replan --> DagGate
    Review -->|"APPROVED"| Ledger["HandoffLedger + WorkOrderOrchestrator + AuditService"]
```

---

## 4. Pillar Specifications

### 4.1 Dynamic Task Decomposition (`ITaskDecompositionStrategy`)
- **Extension Seam:** Inject optional `decompositionStrategy?: ITaskDecompositionStrategy` into `MultiAgentOrchestratorOptions` (mirroring `Planner` + `LlmAssistedPlanStrategy`).
- **Contract:** Accepts `{ objective, projectSummary, autonomyLevel, availableRoles, budget, historicalProfiles }` and emits a structured Zod-validated DAG candidate (`deliverables`, `nodes`, `dependencies`, `estimatedTokens`, `estimatedCostUsd`, `riskLevel`, `acceptanceCriteria`).
- **Fail-Closed Validation Gate:** Every proposed DAG MUST pass:
  1. `CustomOrchestrationNodeSchema` strict Zod validation.
  2. `validateDagAndDepth` (zero cycles, bounded agent count, bounded handoff depth).
  3. Server-side risk & mutating-intent classification (`MUTATING_OBJECTIVE_PATTERN` + `PolicyEngine` rules — the LLM can NEVER downgrade risk or strip `requiresHumanApproval`).
  4. Pre-execution budget verification against `AiResourceAccountingService` (fail-closed when paid costs are `UNKNOWN` under an explicit USD cap).
  5. Automatic deterministic fallback to the 5 Stage 7 templates whenever the LLM is offline, fails schema validation, or breaches policy.
- **Governed Replanning on Partial Failure:** When a non-critical node fails or times out, a replanning hook may propose replacement subtasks, which MUST re-pass the full DAG/Policy/Approval validation gate and never exceed `maxReplanAttempts` (default `2`).

### 4.2 Intelligent Agent Assignment (`IAgentAssignmentStrategy`)
- **Delivered Foundation (Stage 7.3):** [`src/modules/multi-agent/agent-selector.ts`](../src/modules/multi-agent/agent-selector.ts) implements `IntelligentAgentSelector` and `/api/ai/agents/select`, scoring active agents across:
  - Server-verified `ActorRegistry` principal identity, `actorKind`, and `scopes` (strictly read-only — an agent can NEVER acquire new capabilities or scopes during selection).
  - Role, explicit `capabilities`, and `contextRequirements` (`includeKnowledge`, `includeProjectMemories`).
  - Live model compatibility and health via `ModelRouter`.
  - Confidence-gated longitudinal category performance (`ModelIntelligenceService`), latency, and cost preferences.
- **Stage 8 Integration:** Replace `MultiAgentOrchestrator`'s alphabetical `pickAgent(role)` with `IntelligentAgentSelector`, logging every candidate's eligibility, disqualification reason, and score into the run's audit trace.

### 4.3 Advanced Multi-Agent Collaboration
- **Immutable Post-Review Consolidation Invariant:** Enforced since Stage 7.3 P0-3: every non-`REVIEWER` deliverable MUST be a transitive ancestor of the independent `REVIEWER_AGENT` node. No consolidation or follow-up step may silently alter an artifact after independent approval without triggering a brand-new review cycle.
- **Bounded Rework Loop:** When `REVIEWER_AGENT` returns `CHANGES_REQUESTED`, Stage 8 will spawn a targeted revision node feeding back into a fresh independent review node, strictly bounded by `HandoffLedgerService`'s existing `maxReviewCycles = 3` circuit breaker.
- **Explicit Partial-Failure Propagation:** Under `continueOnPartialFailure: true`, downstream nodes receive explicit structured metadata listing failed upstream keys and sanitized error summaries instead of silently omitting them.
- **Governed Tool Execution in `GovernedAgentRuntime`:** Wire `PolicyEngine`, `ProjectExecutionScopeFactory`, and `ToolRegistry` into `GovernedAgentRuntime` so each agent can invoke only the intersection of `agent.capabilities`, `principal.capabilities`, and workspace `.synapse/policy.jsonc`, strictly bounded by `agent.executionLimits.maxToolCalls`.

### 4.4 Adaptive Orchestration
- **Auditable Strategy Selection:** An `AdaptiveStrategySelector` inspects objective complexity, deliverable independence, risk level, autonomy mode, and historical execution success rates:
  - Simple low-risk read-only task -> Single-agent execution (minimal latency/cost).
  - Independent parallel deliverables -> `PARALLEL` with bounded worker pool.
  - Complex multi-stage architecture/implementation -> `HIERARCHICAL` or `REVIEW_BASED`.
  - `HIGH`/`CRITICAL` risk -> Mandatory independent `REVIEWER_AGENT` + `ApprovalCenter` `HUMAN` gate.
- **Slot-Aware Backpressure Worker Pool:** Replace wave-barrier `Promise.all` batches in `MultiAgentOrchestrator` with a bounded concurrency pool synchronized with `AiResourceAccountingService` slots (queueing instead of failing valid nodes with `ResourceLimitError` when `maxConcurrentAgents > defaultMaxConcurrentAiCalls`).

---

## 5. Module Dependency Rules & Acyclicity

```mermaid
flowchart LR
    Kernel["src/kernel (Pure Types)"]
    Storage["src/storage (SQLite WAL + Migrations 001-019+)"]
    Security["src/modules/security"]
    Gateway["src/modules/agent-gateway"]
    AiIntel["src/modules/ai-intelligence"]
    Validation["src/modules/validation"]
    Handoff["src/modules/handoff-ledger"]
    MultiAgent["src/modules/multi-agent"]
    Runtime["src/runtime"]

    Storage --> Kernel
    Security --> Kernel
    Gateway --> Kernel
    Gateway --> Security
    AiIntel --> Kernel
    AiIntel --> Storage
    AiIntel --> Gateway
    Validation --> Kernel
    Validation --> Storage
    Validation --> Gateway
    Validation --> AiIntel
    MultiAgent --> Kernel
    MultiAgent --> AiIntel
    MultiAgent --> Handoff
    MultiAgent --> Security
    Runtime --> MultiAgent
    Runtime --> Validation
```

- **Kernel Purity Invariant:** `src/kernel/` maintains `0` outgoing imports.
- **Zero Cycles Invariant:** `node scripts/audit-deps.mjs` MUST remain `fileCycles: []`, `moduleCycles: []`.
- **Zero Bloat Invariant:** No new production dependencies without documented ADR justification.

---

## 6. Technical Risks & Mitigations

| Risk | Severity | Mitigation |
| --- | --- | --- |
| LLM-generated DAG attempts privilege/risk downgrade or infinite rework | **P0** | Server-side schema + `validateDagAndDepth` + `MUTATING_OBJECTIVE_PATTERN` + `PolicyEngine` + `maxReviewCycles = 3` + `maxReplanAttempts = 2` |
| Post-review consolidation tampering | **P0** | Transitive ancestor closure verification on `reviewerNode` (already enforced in Stage 7.3) |
| Runaway cost during dynamic replanning or parallel tool loops | **P0** | Cumulative run-level USD & token budgets enforced fail-closed in `AiResourceAccountingService`; unpriced paid models blocked when USD budget is active |
| Concurrency deadlock between worker pool and accounting slots | **P1** | FIFO slot queue with per-waiter `AbortSignal` and explicit acquisition timeout |
| Regression in Stage 5 callers when unifying `ProviderRouter` | **P1** | Keep `ProviderRouter` public signature as a facade backed by `ModelRouter` + `AiExecutionEngine` |
