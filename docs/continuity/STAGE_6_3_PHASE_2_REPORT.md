# SYNAPSE — Stage 6.3 Phase 2 Remediation Report (P1 Architectural & Governance Fixes)

> **Date:** 2026-12-09
> **Branch:** `handoff/synapse-continuity-20261204`
> **Baseline Audit:** [STAGE_6_3_ARCHITECTURAL_AUDIT.md](STAGE_6_3_ARCHITECTURAL_AUDIT.md)
> **Phase 1 Report (P0-1..P0-8):** [STAGE_6_3_PHASE_1_REPORT.md](STAGE_6_3_PHASE_1_REPORT.md)
> **Phase 2 Commits:** `6c3c933` (implementation), `4f7df8b` (integration & regression test suite)

---

## 1. Executive Summary

Following the 100% verified completion of Phase 1 (all 8 P0 security blockers eliminated), **Phase 2 remediated all 13 P1 architectural, governance, knowledge-integration, telemetry, and lifecycle findings (`P1-1` through `P1-13`)** identified in the Stage 6.3 Pre-Merge Architectural Audit.

Every remediation preserved kernel purity (`0` outgoing imports from `src/kernel/`), acyclic modular boundaries (`0` file or module cycles across `208` scanned source files), zero added production dependencies, and full compatibility with the existing execution authorities (`WorkEngine`, `PolicyEngine`, `ApprovalCenter`, `ProviderRouter`, `ActorRegistry`, and `AuditService`).

---

## 2. Finding-by-Finding Remediation Matrix

| ID | Finding | Status | Implementation Evidence | Verification Test |
| --- | --- | --- | --- | --- |
| **P1-1** | `HybridKnowledgeSearch` disconnected from `ContextBridge` / real execution | **IMPLEMENTED AND VERIFIED** | Wired `contextBridge.setKnowledgeRetriever(...)` in `src/runtime/runtime.ts` backed by `hybridSearch.search({ mode: "HYBRID" })` with strict project isolation (`itemPid === null \|\| itemPid === projectId`) and `INACCESSIBLE` exclusion; added `referencesSensitiveFile()` filter in `src/modules/context-bridge/bridge.ts`; updated `WorkEngine.planWork()`, `WorkEngine.runWork()`, and `CommandAnalyzer.analyze()` to invoke `buildContextWithKnowledge()`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-1`) |
| **P1-2** | Handoff Package `v1.0.0` unsigned downgrade allowed by default | **IMPLEMENTED AND VERIFIED** | Hardened `HandoffPackageService.importPackage()` (`src/modules/handoff-package/service.ts`) so `allowUnsignedLegacy` defaults to `false` and `requireSignature` defaults to `!allowUnsignedLegacy` (fail-closed against downgrade). Explicit legacy opt-in remains available and always tags packages `UNVERIFIED_LEGACY` + `untrusted: true`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-2 & P1-3`), `tests/security/handoff-crypto.test.ts`, `tests/unit/handoff-package.test.ts` |
| **P1-3** | Revoked Ed25519 keys could be re-registered (un-revoked) and private key remained in Vault | **IMPLEMENTED AND VERIFIED** | Updated `HandoffSigningKeyManager.registerTrustedPublicKey()` (`src/modules/handoff-package/signing-keys.ts`) to deny re-activation of any `REVOKED` keyId with `PolicyDeniedError`; updated `revokeKey()` to purge the private key from `CredentialVault` and clear `vaultCredentialKey`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-2 & P1-3`) |
| **P1-4** | `synapse.verify.run` bypassed `PolicyEngine` on resolved `package.json` scripts and npm lifecycle hooks | **IMPLEMENTED AND VERIFIED** | Updated `SynapseMcpServer` (`src/modules/mcp-server/server.ts`) to read `package.json` and evaluate the resolved target script PLUS `pre<check>` and `post<check>` lifecycle hooks through `PolicyEngine.evaluate({ toolName: "shell.exec", ... })` before spawning `npm run`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-4`) |
| **P1-5** | `ActorRegistry` allowed non-HUMAN `admin:actors` / unauthenticated HUMAN revocation; `ApprovalCenter` accepted unregistered actors | **IMPLEMENTED AND VERIFIED** | Blocked non-HUMAN principals from holding `admin:actors` scope and required verified `HUMAN` + `admin:actors` for `revokePrincipal()` (`src/modules/handoff-ledger/actor-registry.ts`); `ApprovalCenter.decide()` now rejects unregistered actors whenever `actorLookup` is configured (`src/modules/work-engine/approval-center.ts`). | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-5, P1-6 & P1-7`), `tests/unit/approval-center.test.ts` |
| **P1-6** | Client-supplied `WorkOrder.riskLevel` trusted verbatim; `closeWorkOrder()` allowed stale approval after newer failing `RunReceipt` | **IMPLEMENTED AND VERIFIED** | Added server-side `classifyWorkOrderMinimumRisk()` floor in `HandoffLedgerService.createWorkOrder()` (`src/modules/handoff-ledger/ledger-service.ts`) preventing downgrade of HIGH/CRITICAL objectives; hardened `closeWorkOrder()` to bind strictly to newest `latestReceipt` (`checksPassed === true`) and newest `latestVerdict` (`APPROVED`, independent reviewer, matching `receiptId`). | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-5, P1-6 & P1-7`) |
| **P1-7** | `git.merge` classified as `CONDITIONAL` instead of `HUMAN_APPROVAL` | **IMPLEMENTED AND VERIFIED** | Elevated `git.merge` to `HUMAN_APPROVAL` in both `src/modules/security/policy-registry.ts` and `src/modules/security/command-analyzer.ts`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-5, P1-6 & P1-7`) |
| **P1-8** | Computer Use desktop adapter used raw `spawn`, Chromium passed unconditional `--no-sandbox`, DOM `inspect()` unredacted, desktop screenshot unapproved/unaudited | **IMPLEMENTED AND VERIFIED** | Migrated `WindowsDesktopAdapter` (`src/modules/computer-use/desktop-adapter.ts`) to `NodeProcessRunner` (sanitized env, timeout, bounded output, redacted stderr/titles); removed unconditional `--no-sandbox` from `CdpBrowserDriver` (`src/modules/computer-use/browser-agent.ts`); redacted DOM `value`/`label` + scanned prompt injection in `ComputerUseGateway.inspect()`; elevated `captureDesktopScreenshot()` to `HIGH` requiring verified HUMAN approval + `AuditService` records (`src/modules/computer-use/gateway.ts`). | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-8`) |
| **P1-9** | LLM token/cost telemetry disconnected from `ResourceManager`; Daemon `autonomyMode` not synchronized with `PersistentScheduler`; `WORK_PLAN` ran in `OBSERVE`; daemon/scheduler lacked audit logs | **IMPLEMENTED AND VERIFIED** | Wired honest `onUsageRecorded` telemetry from `ProviderRouter`, `AgentLoop`, and `ProjectExecutionScopeFactory` into `ResourceManager` (`tokensUsed`, `estimatedCostUsd`, `getTelemetryCompleteness()` classifying missing cost/token data honestly as `UNKNOWN`/`PARTIAL_UNKNOWN` without fabricating costs); synchronized `daemon.getStatus().autonomyMode` into `PersistentScheduler` via `mostRestrictiveAutonomyMode`; blocked `WORK_PLAN` in effective `OBSERVE` mode; added `AuditService` recording to `SynapseDaemon` and `PersistentScheduler`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-9`) |
| **P1-10** | `runtime.close()` raced async browser teardown against closed SQLite; `SynapseDaemon` self-deadlocked 5s on lease loss; non-owner `stop()` clobbered `RUNNING` state; DB constructor leaked handle on init failure | **IMPLEMENTED AND VERIFIED** | Added `async runtime.dispose()` and race-free synchronous `runtime.close()` using `computerUseGateway.closeLiveDriversDetached()`, `scheduler.abortAllRuns()`, `providerRouter.cancelAllStreams()`, `projectScopeFactory.clearScopes()`, and `eventBus.clear()`; fixed `SynapseDaemon.tickOnce()` lease-loss self-deadlock and prevented non-owner `stop()` from overwriting persisted state; fixed `EXPIRED` session race in `ComputerUseGateway`; closed DB on constructor failure and ran `PRAGMA wal_checkpoint(PASSIVE)` on close (`src/storage/database.ts`). | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-10..P1-13`) |
| **P1-11** | `McpStdioTransport` dropped in-flight async JSON-RPC responses when stdin hit EOF | **IMPLEMENTED AND VERIFIED** | Tracked `inFlight` promises in `McpStdioTransport` (`src/modules/mcp-server/stdio-transport.ts`) and awaited `Promise.allSettled([...this.inFlight])` on `rl.on("close")` before marking `closed = true` and resolving `start()`. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-10..P1-13`) |
| **P1-12** | `SynapseEventBus` propagated uncaught listener exceptions across subscribers | **IMPLEMENTED AND VERIFIED** | Isolated every listener invocation inside `try/catch` in `src/kernel/events.ts`, added `setErrorHandler()` wired to `logger.warn` in `SynapseRuntime`, and added `clear()` for shutdown hygiene. | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-10..P1-13`) |
| **P1-13** | `ApprovalCenter` wrote `work_approvals` and `approval_governance` outside a single transaction and swallowed `WorkError` in hooks | **IMPLEMENTED AND VERIFIED** | Added `SynapseDatabase.transaction()` (`SAVEPOINT`-based) in `src/storage/database.ts`, passed `runInTransaction` to `ApprovalCenter`, wrapped create/decide pairs atomically, and narrowed hook error isolation so `WorkError` propagates cleanly (`src/modules/work-engine/approval-center.ts`). | `tests/integration/stage6-3-p1-remediation.test.ts` (`P1-10..P1-13`) |

---

## 3. Local Verification Gate (Post-Phase 2)

All checks ran cleanly on Windows 11 (Node.js `v26.13.0`, npm `11.20.0`) with zero CPU contention:

| Check | Command | Result | Details |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | **PASS** | `tsc -p tsconfig.typecheck.json --noEmit` — 0 errors |
| Lint & Format | `npm run lint` | **PASS** | `biome check .` — 270 files checked, **0 errors, 0 warnings** |
| Architecture Audit | `node scripts/audit-deps.mjs` | **PASS** | `filesScanned: 208`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []` |
| Production Build | `npm run build` | **PASS** | `tsc -p tsconfig.json` -> `dist/` clean |
| Full Test Suite | `npm test` | **PASS** | **57/57 test files**, **189 passed \| 1 opt-in skipped (190)**, `111.77s`, **0 timeouts** |

---

## 4. Regression & Side-Effect Review

- **Zero regressions** across Stages 1–6.2 (`unit`, `integration`, `security`, `e2e`).
- **Two subtle edge cases caught and fixed during Phase 2 integration testing:**
  1. `SynapseDaemon.stop()` previously loaded persisted `state: "RUNNING"` into a fresh non-owner instance and could clobber the active daemon row; tightened strictly to `if (!ownedLease) return this.getStatus()`.
  2. `PersistentScheduler` previously computed `actionCategory` from the capped `effectiveAutonomyMode` instead of the schedule's intended action, allowing an `EXECUTE` `WORK_PLAN` schedule to run under `OBSERVE`; fixed so `WORK_PLAN` is always denied under effective `OBSERVE` mode.
- **Four legacy test fixtures aligned** (`approval-center.test.ts`, `work-engine.test.ts`, `handoff-package.test.ts`, `stage6-ecosystem-handoff.test.ts`) to use registered `"human-owner"` principals and explicit `allowUnsignedLegacy: true` opt-in for v1.0.0 tests.
