# SYNAPSE — ChatGPT Handoff Package Guide

> **Integration Status:**
> - **Portable Handoff Package Export / Verify / Import:** `IMPLEMENTED AND VERIFIED`.
> - **ChatGPT Real-Time Live Connection to Local SYNAPSE:** `NOT IMPLEMENTED` (ChatGPT cannot connect directly to a local STDIO MCP server; remote HTTP MCP is intentionally deferred until full OAuth/RBAC/TLS governance is designed).

## 1. Package Layout & Cryptographic Trust (`schemaVersion: "2.0.0"` Signed / `"1.0.0"` Legacy)

```text
<package-dir>/
├── manifest.json            # Package ID, author, git state, per-file SHA-256, manifestContentSha256, Ed25519 signature (v2.0.0)
├── workorder.json           # Active WorkOrder, RunReceipts, ReviewVerdicts, immutable transitions
├── project-state.json       # Project summary, open WorkOrders, next steps
├── architecture-context.md  # Redacted ARCHITECTURE_MAP snapshot
├── session-handoff.md       # Redacted SESSION_HANDOFF snapshot
├── evidence.json            # Verification outputs, durations, test counts
└── attachments/             # Optional sanitized text/markdown attachments
```

- **Schema `2.0.0` (Recommended):** Signed with native **Ed25519** (`node:crypto`) over canonical JSON. Private keys live ONLY in OS `CredentialVault` and are never written to disk or packages. Defeats tampering even when an attacker recalculates all SHA-256 hashes.
- **Schema `1.0.0` (Legacy Compatibility):** SHA-256 integrity only. Imported strictly as `UNVERIFIED_LEGACY` and rejected whenever `requireSignature: true` is enforced.

## 2. How ChatGPT Should Interpret a Handoff Package

1. Read `manifest.json` first to verify `packageId`, `schemaVersion`, `signature.keyId` / `publicKeyFingerprint`, `git.branch`, `git.headCommit`, and `createdAt`.
2. Inspect `project-state.json` and `session-handoff.md` for current status, completed changes, and pending work.
3. Inspect `workorder.json` and `evidence.json` for objective verification results (tests, typecheck, lint, build).
4. Produce a structured `ReviewVerdict` or next `WorkOrder` citing exact criteria, risks, and files.

## 3. CLI Commands

```powershell
# Generate a local Ed25519 signing keypair (private key stored ONLY in Windows Credential Manager)
npm run dev -- handoff keygen --owner antigravity-implementer --operator human-owner

# Export public key metadata & SPKI PEM for verification in another environment
npm run dev -- handoff pubkey <keyId>

# Export a redacted, SHA-256 + Ed25519 signed v2.0.0 handoff package
npm run dev -- handoff export --out ./handoff-out --workorder <orderId> --sign-key <keyId>

# Verify schema, SHA-256 hashes, Ed25519 signature, unexpected files, and prompt injection
npm run dev -- handoff verify ./handoff-out

# Import a package from ChatGPT or another environment (always treated as untrusted data)
npm run dev -- handoff import ./handoff-in --origin "chatgpt-session" --register-workorder
```
