# SYNAPSE — Security Invariants

> **Authority Level 3:** These invariants are non-negotiable. Any change weakening them is a critical security regression.

## 1. Human-Only Approval for HIGH / CRITICAL Actions

Actions classified as `HIGH` or `CRITICAL` MUST require explicit approval from a server-verified actor with `actorKind === "HUMAN"`.

Mandatory `HIGH`/`CRITICAL` categories:
- Git `push` and `merge`
- Security policy modifications
- External service exposure (non-loopback bind, tunnels)
- Credential or vault secret access
- Destructive filesystem or database operations (`rm -rf`, `DROP`, `TRUNCATE`, `reset --hard`)
- Permission or scope elevation
- High-risk shell command execution
- Modifications to approval mechanisms or audit configuration

**Strict Enforcement Rules:**
1. **No Self-Approval:** `requestedBy` can NEVER equal `decidedBy`.
2. **No Agent-to-Agent Approval on HIGH/CRITICAL:** An `IMPLEMENTER_AGENT`, `REVIEWER_AGENT`, `SYSTEM_DAEMON`, or `EXTERNAL_SERVICE` can NEVER approve a `HIGH`/`CRITICAL` request (even if initiated by another agent).
3. **Server-Side Identity Verification:** `ApprovalCenter` and `McpServer` resolve actor identity against the server-side `ActorRegistry`; client-claimed `actorKind: "HUMAN"` strings are ignored/rejected if the registered principal is not `HUMAN`.
4. **Expiration:** Approvals carry an `expiresAt` timestamp; expired approvals cannot be decided or consumed.
5. **Content Digest Binding:** Approvals bind a SHA-256 `contentDigest` of the approved operation + resources + parameters. Any post-approval mutation invalidates execution during `revalidateApproval()`.
6. **Single-Use Replay Prevention:** Once consumed (`consumedAt` set), an approval token/ID cannot be replayed for a second execution.

## 2. Identity, Scopes & Least Privilege

- Every actor is represented by a verified `ActorPrincipal` (`actorId`, `actorKind`, `displayName`, `scopes`, `capabilities`, `sessionId`, `issuedAt`, `expiresAt`).
- Expired principals are rejected before tool dispatch.
- **Confused Deputy Prevention:** Tool handlers verify the invoking principal's explicit scopes and capabilities on every call — never delegating with ambient daemon privileges.
- **No Implicit Scope Elevation:** Actors cannot grant themselves or child WorkOrders capabilities beyond their own authorized set without `HUMAN` approval.

## 3. MCP Server Governance

- Transport: local **STDIO** only (no unauthenticated network listener).
- **Non-HUMAN STDIO Binding:** `SynapseMcpServer` and `synapse mcp serve` refuse binding any `HUMAN` principal over automated STDIO; `HUMAN` approvals and administration occur exclusively outside MCP.
- **Zero Client Identity Override:** MCP clients cannot supply `actorId`, `actorKind`, `scopes`, or `capabilities` in `tools/call` parameters; server-side `ActorRegistry` is re-verified on every request (enforcing immediate revocation and session expiration).
- **Fail-Closed HUMAN Bootstrap:** Once any `HUMAN` principal exists in `agent_principals`, registering a new `HUMAN` principal requires an explicit server-verified `HUMAN` registrar.
- All inputs validated via strict `zod` schemas with explicit size/length limits.
- Read tools enforce `WorkspaceGuard` (cross-platform POSIX + Windows traversal defense, symlink skip, sensitive-file blocking) and output size limits.
- `synapse.verify.run` executes only an explicit allowlist (`typecheck`, `lint`, `test`, `build`) via `NodeProcessRunner` with `shell: false` (zero arbitrary shell injection).
- **Explicitly Prohibited MCP Tools (not exposed):** arbitrary shell execution, unrestricted file write/delete, `git push`, `git merge`, policy mutation, credential reading.
- Rate limiting / duplicate-call flood guard and `AbortSignal` cancellation enforced per server session.

## 4. Untrusted Data, Cryptographic Trust & Prompt Injection Defense

- **Authenticity vs. Integrity (Handoff Packages):**
  - SHA-256 alone verifies content consistency, NOT authorship.
  - Schema `v2.0.0` Handoff Packages are cryptographically signed with native **Ed25519** (`node:crypto`) over canonicalized JSON.
  - Private signing keys are stored exclusively inside OS `CredentialVault` (Windows Credential Manager) — never exported in plaintext, never logged, never committed, and never embedded in packages.
  - Verification rejects hash-recalculated tampering without the private key, unknown keys, revoked keys, public-key substitution attacks, schema version tampering, extra fields, and package replay (`packageId` ledger).
  - Legacy `v1.0.0` unsigned packages are never trusted as authentic (`UNVERIFIED_LEGACY`) and are rejected when `requireSignature: true`.
- All external inputs (Web pages, GitHub text, signed or unsigned Handoff Packages, `#synapse-input` Obsidian notes, external tool output) are tagged `untrusted: true`.
- Imported content MUST pass:
  1. Schema & version validation
  2. Unexpected-file / path-traversal / symlink rejection
  3. SHA-256 manifest integrity verification + Ed25519 signature verification (for v2.0.0 Handoff Packages)
  4. `Redactor` secret scrubbing
  5. `PromptInjectionGuard` scanning (high-risk injection directives are flagged/blocked from triggering execution)
  6. Append-only audit recording

## 5. Secret Protection & Local API Boundary

- `Redactor` strips API keys (`AIza*`, `sk-*`, `ghp_*`, `AKIA*`), Bearer tokens, JWTs, PEM private keys, and sensitive env assignments before persistence or export.
- `LocalApiServer` binds exclusively to `127.0.0.1` (`localhost`). Never bind `0.0.0.0` or expose via tunnel without complete RBAC, scoped tokens, and TLS/auth architecture.
- Audit records (`audit_events`) and handoff transitions (`agent_handoff_transitions`) are append-only; no agent API supports deletion or mutation.
- Default `allowPaidProviders` remains `false`.
