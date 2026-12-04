# SYNAPSE — Audit of Governed MCP Tools (17 Tools)

> Comprehensive security and capability audit for every tool exposed by `SynapseMcpServer` ([src/modules/mcp-server/server.ts](../../src/modules/mcp-server/server.ts)).
> **Identity Rule:** MCP STDIO refuses `HUMAN` principal binding and rejects any client-supplied `actorId`, `actorKind`, `scopes`, or `capabilities`. All tool calls are verified server-side against `ActorRegistry` (including immediate revocation/expiry checks) and recorded in the append-only `AuditService`.

## 1. Complete 17-Tool Matrix

| # | Tool Name | Purpose | Type | Required Scope | Required Capability | Default Authorized Actors | Validations & Limits | Audit | Residual Risks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `synapse.status` | Inspect runtime status, security mode, counts | Read | `read:status` | `synapse.status` | Implementer, Reviewer, Daemon | Strict empty Zod schema, redacted output | Append-only (`mcp:synapse.status`) | Low (redacted metadata only) |
| 2 | `synapse.project.list` | List registered projects | Read | `read:projects` | `synapse.project.list` | Implementer, Reviewer, Daemon | Zod enum `ACTIVE\|ARCHIVED`, redacted output | Append-only | Low |
| 3 | `synapse.project.inspect` | Inspect project metadata, works & WorkOrders | Read | `read:projects` | `synapse.project.inspect` | Implementer, Reviewer, Daemon | Zod `projectId` max 128, max 20 works/orders | Append-only | Low |
| 4 | `synapse.file.list` | List non-sensitive files in workspace/project | Read | `read:files` | `synapse.file.list` | Implementer, Reviewer | `WorkspaceGuard`, skips symlinks/`.git`/`node_modules`/sensitive files, `maxEntries<=200` | Append-only | Low (filename disclosure within authorized project only) |
| 5 | `synapse.file.read` | Read non-sensitive workspace/project file | Read | `read:files` | `synapse.file.read` | Implementer, Reviewer | `WorkspaceGuard` anti-traversal/reparse, blocks `.env`/keys, `maxBytes<=131072`, `64KB` truncation, `Redactor`, `PromptInjectionGuard`, `untrusted:true` | Append-only | Medium (untrusted file text; mitigated by tagging & injection scan) |
| 6 | `synapse.file.search` | Search text across non-sensitive files | Read | `read:files` | `synapse.file.search` | Implementer, Reviewer | `WorkspaceGuard`, skips symlinks & files `>512KB`, `maxMatches<=100`, preview `<=240` chars, `Redactor`, `untrusted:true` | Append-only | Low |
| 7 | `synapse.git.status` | Read-only branch, HEAD & working tree status | Read | `read:git` | `synapse.git.status` | Implementer, Reviewer | `NodeProcessRunner` (`shell:false`), `15s` timeout, `64KB` output cap, `Redactor` | Append-only | Low |
| 8 | `synapse.git.diff` | Read-only diff for workspace/project | Read | `read:git` | `synapse.git.diff` | Implementer, Reviewer | `shell:false`, blocks `-` option injection on `targetPath`, `WorkspaceGuard`, `20s` timeout, `64KB` cap, `Redactor`, `PromptInjectionGuard`, `untrusted:true` | Append-only | Medium (untrusted diff text; mitigated by redaction & scan) |
| 9 | `synapse.git.log` | Read-only recent Git commit history | Read | `read:git` | `synapse.git.log` | Implementer, Reviewer | `shell:false`, `limit<=50`, `15s` timeout, `Redactor` | Append-only | Low |
| 10 | `synapse.work.list` | List works and/or WorkOrders | Read | `read:work` | `synapse.work.list` | Implementer, Reviewer, Daemon | Zod enum `works\|workorders\|all`, `limit<=100` | Append-only | Low |
| 11 | `synapse.work.inspect` | Inspect WorkItem or WorkOrder details | Read | `read:work` | `synapse.work.inspect` | Implementer, Reviewer, Daemon | Zod `id` max 128, redacted output | Append-only | Low |
| 12 | `synapse.audit.query` | Read-only query of append-only audit log | Read | `read:audit` | `synapse.audit.query` | Implementer, Reviewer, Daemon | `limit<=100`, no delete/update path exists | Append-only | Low |
| 13 | `synapse.diagnostics.run` | Non-destructive host/runtime diagnostics | Read | `read:diagnostics` | `synapse.diagnostics.run` | Implementer, Reviewer, Daemon | Optional `audit-deps.mjs` (`shell:false`, `30s` timeout), never modifies system | Append-only | Low |
| 14 | `synapse.workorder.create` | Propose & persist a Multi-Agent WorkOrder | Proposal / Mutating (Ledger) | `propose:workorder` | `synapse.workorder.create` | Implementer, Reviewer | Strict Zod bounds, idempotency key, redaction, blocks requesting `approval.decide.high_risk` | Append-only | Low (ledger entry only; no code execution) |
| 15 | `synapse.workorder.update` | Transition WorkOrder, record `RunReceipt`, or verifiable close | Proposal / Mutating (Ledger) | `propose:workorder` | `synapse.workorder.update` | Implementer | CAS optimistic concurrency, `RunReceipt` consistency validation, verifiable closure gate, `ESCALATED_TO_HUMAN` requires HUMAN | Append-only | Low (cannot bypass review/closure gates) |
| 16 | `synapse.workorder.review` | Record independent `ReviewVerdict` | Proposal / Mutating (Ledger) | `review:workorder` | `synapse.workorder.review` | Reviewer | Blocks self-review, blocks duplicate verdicts, blocks non-HUMAN `APPROVED` on `HIGH`/`CRITICAL`, 3-cycle circuit breaker | Append-only | Low (enforces independent review & human-only high risk) |
| 17 | `synapse.verify.run` | Run allowlisted `typecheck\|lint\|test\|build` | Verification (`shell:false`) | `run:verify` | `synapse.verify.run` | Implementer | Strict enum allowlist (`typecheck\|lint\|test\|build`), `process.execPath` + `npm-cli.js` (`shell:false`), `timeoutMs: 10s..300s`, `AbortSignal` cancellation, `Redactor` | Append-only | Medium (executes repository npm scripts inside authorized project root; mitigated by strict allowlist, timeout, and cancellation) |

## 2. Explicitly Prohibited Operations (Not Exposed in MCP)

- Arbitrary shell execution (`shell.exec`)
- Unrestricted file creation, editing, or deletion (`file.create`, `file.edit`, `file.delete`)
- Remote Git mutations (`git.push`, `git.merge`, `git.commit`, `git.checkout`)
- Security policy or approval mechanism modification
- OS Credential Vault secret reads
- `HUMAN` actor binding over STDIO
