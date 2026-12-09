# SYNAPSE — Stage 6.4 Integration Report
## Application Integration, Work Lifecycle & Operational Cohesion (`P1-14`)

> **Date:** 2026-12-09
> **Branch:** `handoff/synapse-stage6.4-20261209` (isolated branch from verified `handoff/synapse-continuity-20261204` at `2c961d34fccab4be248dee6bfe691651f7554bdc`; `main` untouched at `13ca922e1858561a3c9fc1e2cf3e972c1558efd3`)
> **Verified Pre-Stage 6.4 Backup:** `C:\Users\user\Downloads\synapse-backups\pre-stage6.4-20261209\synapse-pre-stage6.4-20261209.bundle` (`git bundle verify` PASS)
> **Scope:** Close remaining audit finding **`P1-14`** (Stage 6 Integration: API/UI/SSE connectivity and `WorkOrder ↔ WorkItem` lifecycle integration).

---

## 1. Initial Diagnosis

Before Stage 6.4, Stage 6 (`ActorRegistry`, `HandoffLedgerService`, `HandoffPackageService`, `ObsidianBridgeService`, `SynapseMcpServer`) operated cleanly through CLI and MCP STDIO, while Stages 1–5 operated through `WorkEngine`, `LocalApiServer`, `SseBroker`, and Workspace UI. However, five concrete integration gaps kept the workspace fragmented:

1. **`WorkOrder ↔ WorkItem` silo:** `agent_work_orders` and `work_items` had zero persistent relational linkage; completing or failing a `WorkItem` did not update or feed `RunReceipt` evidence back to a `WorkOrder`.
2. **No Stage 6 HTTP operational API:** `LocalApiServer` had `0` endpoints for `WorkOrder`s, linked `WorkItem`s, execution/recovery/cancellation, `RunReceipt`s, independent `ReviewVerdict`s, closure gates, or registered `ActorPrincipal` inspection.
3. **Incomplete & unscoped SSE:** `SseBroker` omitted `handoff:*`, `obsidian:synced`, and unified lifecycle events; frames lacked monotonic `id:` sequence numbers, `Last-Event-ID` replay, `resync_required` signaling, error-isolated writes, and `?projectId=` isolation.
4. **No WorkOrder operational visibility in Workspace UI:** Operators could not view, create, execute, recover, approve, review, or close `WorkOrder`s from the browser UI, nor see real aggregated progress across linked `WorkItem`s.
5. **Minor API error/UX gaps:** `HANDOFF_ERROR` and `IDENTITY_ERROR` fell through to HTTP `500` in `sendError()`; `app-script.ts` still passed redundant `actor: "human-operator"` to `/api/commands/commit`.

---

## 2. Problems Found & Root-Cause Resolutions

| Area | Root Cause Found | Resolution Implemented |
| --- | --- | --- |
| Persistence | No join table associating `agent_work_orders` to `work_items` | Append-only Migration `017-stage6-4-workorder-links.ts` (`work_order_work_items` with `PRIMARY KEY (order_id, work_id)` and `UNIQUE (work_id)`) |
| Lifecycle Coordination | No bridge coordinating `HandoffLedgerService`, `WorkEngine`, and `ApprovalCenter` | New acyclic module `src/modules/work-order-orchestrator/` (`WorkOrderOrchestrator`) coordinating creation, decomposition, execution, duplicate-run protection, approval pauses, failure receipts, crash recovery, safe cancellation, independent review, and closure gates |
| HTTP API | `routes.ts` dispatched only Stages 1–5; `sendError()` lacked `HANDOFF_ERROR`/`409`/`404` mapping | New governed `src/modules/local-api/routes-stage6.ts` + HTTP status mappings in `security.ts` + `?projectId=` isolation on `/api/works/:workId`, `/api/overview`, and `/api/workorders/*` |
| Real-Time SSE | `SseBroker` broadcast unscoped frames with no IDs, replay buffer, or Stage 6 events | Upgraded `src/modules/local-api/sse.ts` with monotonic `id: <seq>`, 500-event ring buffer, `Last-Event-ID` / `?lastEventId=` replay, `resync_required` frame, strict `?projectId=` / `?workOrderId=` scoping, `try/catch` socket writes, and all 28 `SynapseEventMap` events |
| Workspace UI | Zero WorkOrder view; SSE client did not pass `lastEventId`/`projectId` or resync on reconnect | New `src/modules/workspace-ui/views-stage6.ts` (`Work Orders` view), updated `api-client.ts`, `app-script.ts`, `views-ops.ts`, and `index.ts` showing real backend progress, closure blockers, approvals, receipts, verdicts, and transitions |

---

## 3. Architecture Before vs. After Integration

### Before Stage 6.4
```mermaid
flowchart LR
  UI["Workspace UI"] --> API["LocalApiServer (Stages 1-5)"]
  API --> WE["WorkEngine / WorkItems"]
  API --> SSE["SseBroker (no IDs/replay/scope)"]
  MCP["MCP STDIO / CLI"] --> HL["HandoffLedger (WorkOrders)"]
  WE -. "DISCONNECTED" .- HL
```

### After Stage 6.4
```mermaid
flowchart TD
  UI["Workspace UI (Overview + Work Orders + Planner + Approvals)"] --> API["LocalApiServer (127.0.0.1, Server-Bound ActorPrincipal, CSRF, Audit)"]
  API --> ORCH["WorkOrderOrchestrator"]
  API --> SSE["SseBroker (Monotonic ID, Replay Buffer, Project/Order Scope)"]
  ORCH --> HL["HandoffLedgerService (Sole WorkOrder / Receipt / Verdict / Closure Authority)"]
  ORCH --> WE["WorkEngine (Sole WorkItem / Task DAG / Recovery Authority)"]
  ORCH --> AC["ApprovalCenter (Sole Human-Only Approval Authority)"]
  ORCH --> EB["SynapseEventBus (operational:lifecycle + handoff:* + work:event)"]
  EB --> SSE
  HL --> DB["SQLite (Migrations 001..017, work_order_work_items)"]
  WE --> DB
  AC --> DB
```

---

## 4. Unified 13-Step Operational Lifecycle Implemented

1. **Request (`POST /api/workorders`):** Authenticated principal creates a `WorkOrder` (idempotent via `idempotencyKey`; server-side `riskLevel` floor enforced; client `createdBy` spoofing rejected with `403`).
2. **Planning & Decomposition:** `WorkOrderOrchestrator` creates 1+ linked `WorkItem`(s) via `WorkEngine.createWork()` and plans them via `WorkEngine.planWork()`.
3. **Persistent Association:** `work_order_work_items` links `order_id` ↔ `work_id` (`PRIMARY`, `SUBTASK`, `VERIFICATION`) with `UNIQUE (work_id)` ownership and strict same-project enforcement.
4. **Governed Execution (`POST /api/workorders/:id/execute`):** Enforces duplicate-execution lock (`409 Conflict` if already running or interrupted `RUNNING`), transitions `WorkOrder` to `IN_PROGRESS`, runs eligible linked `WorkItem`s via `WorkEngine.runWork()`.
5. **Real-Time Tracking:** Normalized `operational:lifecycle` events (`eventId`, `timestamp`, `correlationId`, `workOrderId`, `workItemId`, `taskId`, `projectId`, `actorId`, `eventType`, `summary`, redacted `payload`) flow through `SynapseEventBus` → `SseBroker` with monotonic SSE `id:` and project scoping.
6. **Human Approval Gate:** Mutating tasks enter `WAITING_APPROVAL` and register in `ApprovalCenter`; `WorkOrder` stays `IN_PROGRESS` (`blockedOnApproval: true`) without fabricating receipts. Approving via `POST /api/approvals/:id/decide` (`HUMAN` only) enables continuation via `ApprovalCenter.revalidateAndConsume()`; denying keeps work `BLOCKED` and blocks closure.
7. **Failure Propagation:** Failed `WorkItem`s record a failing `RunReceipt` (`checksPassed: false`, real errors), emit `EXECUTION_FAILED`, and block closure.
8. **Safe Cancellation (`POST /api/workorders/:id/cancel`):** Cancels all non-terminal linked `WorkItem`s via `WorkEngine.cancelWork()` and transitions `WorkOrder` to `CANCELLED`.
9. **Restart & Crash Recovery (`POST /api/workorders/:id/recover`):** Reopens persisted SQLite state and runs `WorkEngine.resumeWork()` so `WorkRecoveryService` preserves completed tasks (zero replay of completed non-idempotent tasks) and reconciles `WorkOrder` status.
10. **Verification & RunReceipt:** Only when ALL linked `WorkItem`s reach `COMPLETED` does `WorkOrderOrchestrator` submit a passing `RunReceipt` (`checksPassed: true`, linked `work:<id>:COMPLETED` evidence refs) moving `WorkOrder` to `IN_REVIEW` — **never** auto-closing.
11. **Independent Review (`POST /api/workorders/:id/review`):** Verified independent reviewer records `ReviewVerdict` (`APPROVED` / `CHANGES_REQUESTED` / `REJECTED`); self-review and `reviewerId` spoofing are denied (`403`); `HIGH`/`CRITICAL` approvals require verified `HUMAN`.
12. **Verifiable Closure (`POST /api/workorders/:id/close`):** Enforces `0` pending approvals, `100%` `COMPLETED` linked `WorkItem`s, latest passing `RunReceipt`, and latest independent `APPROVED` `ReviewVerdict` matching `receiptId`.
13. **Persistent History & SSE Reconnect Recovery:** All transitions, receipts, verdicts, links, and audits survive restarts in SQLite; reconnecting SSE clients replay missed frames via `Last-Event-ID` / `/api/events/replay` and trigger full REST state reload on `resync_required`.

---

## 5. Module, Migration, API, SSE & UI Changes

### Modules Added / Modified
- **New module:** `src/modules/work-order-orchestrator/` (`orchestrator.ts`, `index.ts`) — wired into `SynapseRuntime` (`runtime.workOrderOrchestrator`) and exported in `src/index.ts`.
- **Kernel (zero outgoing imports preserved):** `src/kernel/stage6-types.ts` (added `WorkOrderWorkItemLink`, `WorkOrderProgressSummary`, `OperationalLifecycleEventType`, `OperationalLifecycleEvent`), `src/kernel/events.ts` (added `"operational:lifecycle"`).
- **Storage:** `src/storage/migrations/017-stage6-4-workorder-links.ts` (append-only, version `17`), `src/storage/migrations/index.ts`, `src/storage/repositories/handoff-repository.ts` (`linkWorkItem`, `unlinkWorkItem`, `listWorkItemLinks`, `findOrderIdByWorkId`).
- **Local API & SSE:** `src/modules/local-api/routes-stage6.ts` (new), `src/modules/local-api/sse.ts`, `src/modules/local-api/routes.ts`, `src/modules/local-api/security.ts`.
- **Workspace UI:** `src/modules/workspace-ui/views-stage6.ts` (new), `src/modules/workspace-ui/index.ts`, `src/modules/workspace-ui/api-client.ts`, `src/modules/workspace-ui/app-script.ts`, `src/modules/workspace-ui/views-ops.ts`.

### Governed API Endpoints Added / Updated
- `GET /api/workorders` (`?projectId=`, `?status=`, `?assignedTo=`, `?limit=`)
- `POST /api/workorders` (audited, server-bound `createdBy`)
- `GET /api/workorders/:orderId` (`?projectId=` isolation enforced)
- `GET /api/workorders/:orderId/work-items` (`?projectId=` isolation enforced)
- `POST /api/workorders/:orderId/work-items` (create or link existing WorkItem, same-project enforced, audited)
- `POST /api/workorders/:orderId/execute` (duplicate execution `409`, audited)
- `POST /api/workorders/:orderId/recover` (restart recovery without task replay, audited)
- `POST /api/workorders/:orderId/cancel` (cascaded safe cancel, audited)
- `POST /api/workorders/:orderId/receipts` (explicit `RunReceipt`, audited)
- `POST /api/workorders/:orderId/review` (independent `ReviewVerdict`, `HUMAN` gate on `HIGH`/`CRITICAL`, audited)
- `POST /api/workorders/:orderId/close` (full closure gate, `HUMAN` gate on `HIGH`/`CRITICAL`, audited)
- `GET /api/actors` (read-only registered principal status)
- `GET /api/events/replay` (`?afterEventId=`, `?projectId=`, `?workOrderId=`, `?limit=`)
- Updated `GET /api/events/stream` (`?projectId=`, `?workOrderId=`, `?lastEventId=`, `Last-Event-ID` header)
- Updated `GET /api/overview` (real `workOrdersTotal`, `workOrdersActive`, `workOrdersInReview`, `recentWorkOrders`, `?projectId=` scoping)
- Updated `GET /api/works/:workId` (`?projectId=` isolation + `workOrderId` reverse link)

### SSE Events Forwarded
All 28 `SynapseEventMap` events (Stages 1–6.4), including newly bridged:
- `operational:lifecycle` (`WORKORDER_CREATED`, `PLANNING_COMPLETED`, `WORKITEMS_CREATED`, `EXECUTION_STARTED`, `PROGRESS_UPDATED`, `APPROVAL_REQUESTED`, `APPROVAL_GRANTED`, `APPROVAL_DENIED`, `EXECUTION_INTERRUPTED`, `EXECUTION_FAILED`, `RECOVERY_STARTED`, `VERIFICATION_COMPLETED`, `REVIEW_COMPLETED`, `WORKORDER_CLOSED`, `WORKORDER_CANCELLED`)
- `handoff:order_updated`, `handoff:receipt_recorded`, `handoff:verdict_recorded`, `obsidian:synced`
- Control frames: `connected` (with `latestEventId`) and `resync_required`

---

## 6. Verification Results (Local Full Gate — 2026-12-09)

Added `tests/e2e/stage6-4-operational-integration.test.ts` validating all **20 mandatory Stage 6.4 scenarios** end-to-end against real SQLite persistence, real HTTP/SSE streams, real `ApprovalCenter`, real `HandoffLedger`, and UI asset serving, plus updated `tests/unit/storage.test.ts` for Migration `017`.

| Check | Command | Result | Details |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | **PASS** | `0` errors |
| Lint & Format | `npm run lint` | **PASS** | `biome check .` — `276` files checked, **`0` errors, `0` warnings** |
| Architecture Audit | `node scripts/audit-deps.mjs` | **PASS** | `filesScanned: 213`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []` |
| Production Build | `npm run build` | **PASS** | `tsc -p tsconfig.json` -> `dist/` clean |
| Full Test Suite | `npm test` | **PASS** | **58/58 test files**, **192 passed \| 1 opt-in live-Gemini skipped (193)**, `97.79s`, **`0` timeouts** |

---

## 7. Remaining Limitations & Out-of-Scope Items

- **No push executed:** Per Stage 6.4 Git scope control, all changes remain committed locally on isolated branch `handoff/synapse-stage6.4-20261209` pending explicit operator authorization to push and run remote GitHub Actions CI (`ubuntu-latest` + `windows-latest`).
- **Single-operator LocalApiServer binding:** The local web UI binds one server-side principal (`human-owner` by default); independent review of a receipt executed directly by `human-owner` intentionally requires a distinct principal (e.g. `chatgpt-reviewer` via MCP/Handoff Package or separate reviewer session) to preserve anti-self-review invariants.
- **Transient SSE buffer:** The 500-event in-memory SSE replay buffer is intentionally transient; clients reconnecting across restarts receive `resync_required` and recover authoritative state from SQLite via REST.
- **Unchanged external host dependencies:** `Ollama`, `FFmpeg`, `Whisper`, real personal Obsidian vault path, and live Antigravity global IDE MCP registration remain external/opt-in as documented in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).
