# SYNAPSE — ChatGPT Handoff Package Guide

> **Integration Status:**
> - **Portable Handoff Package Export / Verify / Import:** `IMPLEMENTED AND VERIFIED`.
> - **ChatGPT Real-Time Live Connection to Local SYNAPSE:** `NOT IMPLEMENTED` (ChatGPT cannot connect directly to a local STDIO MCP server; remote HTTP MCP is intentionally deferred until full OAuth/RBAC/TLS governance is designed).

## 1. Package Layout (`schemaVersion: "1.0.0"`)

```text
<package-dir>/
├── manifest.json            # Package ID, author, git state, per-file SHA-256 hashes, manifestContentSha256
├── workorder.json           # Active WorkOrder, RunReceipts, ReviewVerdicts, immutable transitions
├── project-state.json       # Project summary, open WorkOrders, next steps
├── architecture-context.md  # Redacted ARCHITECTURE_MAP snapshot
├── session-handoff.md       # Redacted SESSION_HANDOFF snapshot
├── evidence.json            # Verification outputs, durations, test counts
└── attachments/             # Optional sanitized text/markdown attachments
```

## 2. How ChatGPT Should Interpret a Handoff Package

1. Read `manifest.json` first to verify `packageId`, `git.branch`, `git.headCommit`, and `createdAt`.
2. Inspect `project-state.json` and `session-handoff.md` for current status, completed changes, and pending work.
3. Inspect `workorder.json` and `evidence.json` for objective verification results (tests, typecheck, lint, build).
4. Produce a structured `ReviewVerdict` or next `WorkOrder` citing exact criteria, risks, and files.

## 3. CLI Commands

```powershell
# Export a redacted, SHA-256-verified handoff package
npm run dev -- handoff export --out ./handoff-out --workorder <orderId>

# Verify integrity & check for unexpected files or prompt injection
npm run dev -- handoff verify ./handoff-out

# Import a package from ChatGPT or another environment (always treated as untrusted data)
npm run dev -- handoff import ./handoff-in --origin "chatgpt-session" --register-workorder
```
