# SYNAPSE — Ecosystem Integration Roadmap

> Tracks real vs. test-validated vs. prepared status for every ecosystem component. Never label a prepared contract as a live integration.

## 1. Component Status Matrix

| Component | Current Integration Mode | Target Next Step | External Dependency / Gate |
| --- | --- | --- | --- |
| **SYNAPSE Core** | Local runtime, SQLite WAL+FTS5, CLI, Loopback API, Handoff Ledger | Maintain single-source governance | None |
| **MCP Server (STDIO)** | Local JSON-RPC 2.0 STDIO server (`synapse mcp serve`), verified with real STDIO client | Connect inside Antigravity MCP host config and verify live tool discovery | Host MCP configuration reload & human verification |
| **Antigravity** | Local workspace engineer; MCP client configuration template prepared | Live MCP tool invocation from Antigravity host | User-approved MCP config registration |
| **ChatGPT** | Portable Handoff Package export/import/verify (`synapse handoff ...`) + continuity docs | Attach exported Handoff Package in ChatGPT sessions; evaluate remote MCP only after RBAC/auth redesign | ChatGPT cannot access local STDIO directly; remote HTTP MCP requires full OAuth/RBAC review |
| **Obsidian** | Configurable `ObsidianBridge` adapter verified on isolated temporary vault | Configure user's actual Obsidian vault path and run initial export | User must explicitly supply vault path |
| **PowerShell (Windows)** | Improved `PowerShellAdapter` / `NodeProcessRunner` + `scripts/powershell/*.ps1` operational suite | Optional scheduled diagnostics with explicit human approval | Never auto-register startup tasks or admin services |
| **GitHub & CI** | Handoff branch `handoff/synapse-continuity-20261204` + `.github/workflows/ci.yml` | Human review of PR and manual merge to `main` | Human approval + GitHub authentication |

## 2. Explicit Non-Goals (Current Stage)

- **No public tunneling of `LocalApiServer`:** The 66+ loopback routes use a single local session token and MUST NOT be exposed to the internet.
- **No direct push or auto-merge to `main`:** All publications occur on dedicated handoff branches for human review.
- **No automatic installation of host binaries:** Ollama, FFmpeg, and Whisper remain optional host dependencies with diagnostics and fallbacks.
- **No automatic modification of personal Obsidian vaults or global Antigravity config without backup/consent.**
