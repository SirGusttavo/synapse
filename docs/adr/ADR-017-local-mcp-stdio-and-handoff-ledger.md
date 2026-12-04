# ADR-017: Governed Local MCP STDIO Server & Multi-Agent Handoff Ledger

- **Status:** Accepted
- **Date:** 2026-12-04
- **Stage:** Stage 6 — Ecosystem Integration, Agent Continuity & Development Handoff

## Context

SYNAPSE needed a structured, governed local protocol so AI engineering clients (such as Antigravity) can inspect project state, Git, files, WorkOrders, diagnostics, and verification checks without exposing arbitrary shell access or weakening the loopback-only LocalApiServer. Additionally, multi-agent collaboration required persistent WorkOrders, RunReceipts, ReviewVerdicts, and anti-loop safeguards.

## Decision

1. Implement `src/modules/mcp-server/` natively over JSON-RPC 2.0 STDIO using existing `zod` and Node built-in `readline` — adding **zero new production dependencies**.
2. Expose 17 governed tools (13 read-only + 3 WorkOrder ledger tools + shell-free allowlisted `synapse.verify.run` with `timeoutMs = 180_000..300_000`), safe redacted continuity resources, and operational prompts. Explicitly omit arbitrary shell, unrestricted write/delete, `git push`, `git merge`, policy mutations, and credential access.
3. Enforce server-bound `ActorPrincipal` authorization, `WorkspaceGuard`, `Redactor`, shared `scanForPromptInjection`, sliding-window rate limits, duplicate-call flood guard, `AbortSignal` cancellation, and append-only `AuditService` logging.
4. Persist the Multi-Agent Handoff Ledger (`agent_work_orders`, `agent_run_receipts`, `agent_review_verdicts`, `agent_handoff_transitions`) in SQLite Migration `016` with transactional writes, idempotency keys, parent/child linking, a 3-cycle review circuit breaker (`ESCALATED_TO_HUMAN`), and verifiable closure gates.

## Consequences

- Zero bloat: `package.json` stays at 4 production dependencies and the module graph remains strictly acyclic.
- ChatGPT cannot connect directly to local STDIO; this external constraint is documented honestly and addressed via portable Handoff Packages (ADR-018).
