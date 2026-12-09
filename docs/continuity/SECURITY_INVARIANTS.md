# SYNAPSE — Security Invariants

> **Authority Level 3:** These invariants are non-negotiable. Any change weakening them is a critical security regression.

## 1. Human-Only Approval for HIGH / CRITICAL Actions

Actions classified as `HIGH` or `CRITICAL` MUST require explicit approval from a server-verified actor with `actorKind === "HUMAN"` and `approve:high_risk` / `approval.decide.high_risk`.

Mandatory `HIGH`/`CRITICAL` categories:
- Git `push` and `merge` (`git.merge` elevated to `HUMAN_APPROVAL` in both `PolicyEngine` and `analyzeShellCommand`)
- Security policy modifications
- External service exposure (non-loopback bind, tunnels)
- Credential or vault secret access (reserved prefixes `handoff.ed25519.` and `handoff.truststore.` blocked on generic vault HTTP endpoints)
- Destructive filesystem or database operations (`rm -rf`, `DROP`, `TRUNCATE`, `reset --hard`)
- Permission or scope elevation (`admin:actors` restricted exclusively to `HUMAN`)
- High-risk shell command execution and full desktop screenshots (`ComputerUseGateway.captureDesktopScreenshot`)
- Modifications to approval mechanisms or audit configuration

**Strict Enforcement Rules:**
1. **No Self-Approval:** `requestedBy` can NEVER equal `decidedBy`.
2. **No Agent-to-Agent Approval on HIGH/CRITICAL:** An `IMPLEMENTER_AGENT`, `REVIEWER_AGENT`, `SYSTEM_DAEMON`, or `EXTERNAL_SERVICE` can NEVER approve a `HIGH`/`CRITICAL` request (even if initiated by another agent).
3. **Server-Side Identity Verification:** `ApprovalCenter`, `LocalApiServer`, `ComputerUseGateway`, and `SynapseMcpServer` resolve actor identity strictly against the server-side `ActorRegistry`. Unregistered actors are rejected; client-claimed `actorKind`, `decidedBy`, `approvedByHuman`, scopes, or capabilities are never trusted.
4. **Expiration & Transactional Consistency:** Approvals carry an `expiresAt` timestamp; `work_approvals` and `approval_governance` mutations execute atomically inside SQLite `SAVEPOINT` transactions.
5. **Content Digest Binding & Revalidation:** `WorkEngine.runWork()` invokes `ApprovalCenter.revalidateAndConsume()` with SHA-256 `computeWorkTaskApprovalPayloadDigest()` before running any approval-gated task. Direct `WorkEngine.approveTask()` bypass is blocked whenever `ApprovalCenter` is active.
6. **Single-Use Replay Prevention:** Once consumed (`consumedAt` set), an approval ID cannot be replayed for a second execution.

## 2. Identity, Scopes & Least Privilege

- Every actor is represented by a verified `ActorPrincipal` (`actorId`, `actorKind`, `displayName`, `scopes`, `capabilities`, `sessionId`, `issuedAt`, `expiresAt`).
- Expired or revoked principals are rejected immediately on every request.
- Only verified `HUMAN` principals may hold `admin:actors` or revoke other `HUMAN` principals.
- `WorkOrder.riskLevel` is bounded below by a server-side risk classifier (`classifyWorkOrderMinimumRisk()`), preventing callers from downgrading HIGH/CRITICAL objectives to `LOW`.
- `HandoffLedgerService.closeWorkOrder()` binds strictly to the newest `RunReceipt` (`checksPassed === true`) and newest independent `ReviewVerdict` (`APPROVED`, matching `receiptId`).

## 3. MCP Server Governance

- Transport: local **STDIO** only (no unauthenticated network listener), with graceful in-flight response draining on stdin EOF.
- **Non-HUMAN STDIO Binding:** `SynapseMcpServer` and `synapse mcp serve` refuse binding any `HUMAN` principal over automated STDIO; `HUMAN` approvals and administration occur exclusively outside MCP.
- **Zero Client Identity Override:** MCP clients cannot supply `actorId`, `actorKind`, `scopes`, or `capabilities` in `tools/call` parameters; server-side `ActorRegistry` is re-verified on every request.
- **Central Security Authority Reuse:** `synapse.file.*` delegates to `FileManager` (`WorkspaceGuard` + `.synapse/policy.jsonc`), `synapse.git.*` delegates to `GitManager` / `buildSafeGitGlobalArgs` (neutralizing repo-local `core.hooksPath`, `core.fsmonitor`, `diff.external`, `filter.clean`), and `synapse.verify.run` evaluates the resolved `package.json` script plus `pre`/`post` lifecycle hooks via `PolicyEngine` before spawning `npm run` (`shell: false`).
- **Explicitly Prohibited MCP Tools (not exposed):** arbitrary shell execution, unrestricted file write/delete, `git push`, `git merge`, policy mutation, credential reading.

## 4. Untrusted Data, Cryptographic Trust & Prompt Injection Defense

- **Authenticity vs. Integrity (Handoff Packages):**
  - Schema `v2.0.0` Handoff Packages are cryptographically signed with native **Ed25519** (`node:crypto`) over canonicalized JSON.
  - Private signing keys live exclusively inside OS `CredentialVault` and are purged upon key revocation.
  - `.synapse/handoff-trust-store.json` is blocked from workspace file access (`WorkspaceGuard`) and integrity-protected with a Vault-backed HMAC-SHA256 (`handoff.truststore.hmac.v1`); any tampering or symlink substitution triggers fail-closed rejection (`isTampered()`).
  - Revoked `keyId` entries are permanently non-reactivatable (un-revocation is denied).
  - `importPackage()` fails closed on unsigned `v1.0.0` legacy packages by default (`allowUnsignedLegacy: false`); explicit opt-in imports strictly as `UNVERIFIED_LEGACY` + `untrusted: true`.
- All external inputs (Web pages, GitHub text, Handoff Packages, Obsidian notes, Computer Use DOM snapshots) are treated as untrusted data and passed through `Redactor` and `PromptInjectionGuard`.

## 5. Computer Use, Provider Cost Control & Local API Boundary

- **Computer Use SSRF & Redirect Defense:** Default domain allowlist excludes `127.0.0.1` and `localhost`; private/loopback/cloud-metadata hosts are blocked; `openSession()` intersects caller domains with persisted `DomainPolicyConfig`; post-redirect URL checks are never skipped; DOM `inspect()` redacts values/labels and scans prompt injection; `WindowsDesktopAdapter` executes via `NodeProcessRunner` with sanitized environment.
- **Mandatory Local-First Provider Routing:** `AgentGateway.generateInteraction()` enforces `allowPaidProviders` (`false` by default) centrally; `AgentLoop`, `ProjectExecutionScopeFactory`, and `AgentLoopTaskExecutor` route via `ProviderRouter`; real LLM tokens and honest cost completeness (`KNOWN` / `PARTIAL_UNKNOWN` / `UNKNOWN`) feed `ResourceManager`.
- **Autonomy Sync & Audit:** `PersistentScheduler` enforces `mostRestrictiveAutonomyMode(daemonMode, scheduleMode)`, blocks `WORK_PLAN` in effective `OBSERVE` mode, and logs audit events alongside `SynapseDaemon`.
- **LocalApiServer Bootstrap & Route Governance:** Bound exclusively to `127.0.0.1`; `GET /` returns `401` without setting session cookies or leaking `csrfToken`; initial session establishment requires single-use `/auth/exchange?token=...`; all mutating routes (including `/api/workorders/*`) enforce server-verified `ActorPrincipal` (rejecting client `createdBy`/`reviewerId`/`decidedBy` spoofing with `403`), CSRF, `HUMAN` high-risk gates, and `AuditService` logging.
- **WorkOrder ↔ WorkItem Isolation & Lifecycle Integrity:** `WorkOrderOrchestrator` enforces same-project isolation on WorkOrder/WorkItem reads, linking, and SSE streams (`?projectId=`), blocks duplicate concurrent executions (`409 Conflict`), never auto-closes a `WorkOrder` upon `WorkItem` completion (requires passing `RunReceipt`, independent `APPROVED` `ReviewVerdict`, `0` pending approvals, and `100%` completed linked `WorkItem`s), and treats transient SSE replay buffers strictly as an event cache (SQLite remains authoritative).
- **Secret Protection:** `Redactor` strips API keys, Bearer tokens, JWTs, PEM private keys, and sensitive env values; `AudiovisualPipeline.processLocalMediaFile()` enforces `WorkspaceGuard`; `ContextBridge` filters sensitive file paths from semantic knowledge snippets.
