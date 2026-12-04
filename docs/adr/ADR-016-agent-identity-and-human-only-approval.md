# ADR-016: Server-Verified Agent Identity & Human-Only Approval Governance

- **Status:** Accepted
- **Date:** 2026-12-04
- **Stage:** Stage 6 — Ecosystem Integration, Agent Continuity & Development Handoff

## Context

Prior to Stage 6, `ApprovalCenter` blocked self-approval (`requestedBy === decidedBy`) but lacked server-verified actor types (`HUMAN` vs. agents/daemons), approval expiry, post-approval payload integrity binding, and single-use replay protection. In a multi-agent workspace (ChatGPT + Antigravity + SYNAPSE), an agent could theoretically approve another agent's `HIGH`/`CRITICAL` request or spoof a human actor label if identity were trusted from client payloads.

## Decision

1. Introduce `ActorPrincipal` (`HUMAN`, `IMPLEMENTER_AGENT`, `REVIEWER_AGENT`, `SYSTEM_DAEMON`, `EXTERNAL_SERVICE`) stored in SQLite (`agent_principals`, Migration `016`) and resolved exclusively server-side via `ActorRegistry`.
2. Persist `ApprovalGovernanceRecord` (`approval_governance`) binding every approval to:
   - `riskLevel` (`LOW` | `MEDIUM` | `HIGH` | `CRITICAL`) and `requiresHumanOnly` flag
   - SHA-256 `contentDigest` of the approved operation, resources, impact, reason, and payload digest
   - Unique `nonce`, `expiresAt`, and atomic single-use `consumedAt`
3. Enforce Human-Only Approval: `HIGH`/`CRITICAL` operations (git push, merge, policy edits, service exposure, credential access, destructive commands, permission/approval edits) require a server-verified active `HUMAN` principal with `approve:high_risk` scope.
4. Reject identity spoofing (`claimedActorKind` mismatch), expired approvals/tokens, post-approval payload tampering, replay attempts, and non-HUMAN scope/capability elevation.
5. **Stage 6.2 Hardening:** Refuse `HUMAN` principal binding on automated MCP STDIO sessions (`SynapseMcpServer` and `synapse mcp serve`), reject client-injected `actorId`/`actorKind`/`scopes`/`capabilities` parameters on MCP calls, enforce immediate revocation/expiry on every MCP message, and require an explicit server-verified `HUMAN` registrar before adding any additional `HUMAN` principal after bootstrap.

## Consequences

- Agents can collaborate safely without risk of agent-to-agent privilege collusion or compromised MCP client escalation to `HUMAN`.
- Existing Stage 3 `MEDIUM` approval flows remain backward-compatible.
- All adversarial scenarios are locked in `tests/security/stage6-governance-security.test.ts` and `tests/security/stage6-2-identity-ledger-audit.test.ts`.
