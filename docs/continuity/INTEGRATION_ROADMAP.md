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
| **AI Providers (6 Adapters)** | Unified `IAgentProvider` contract verified via contract/mock HTTP suites for Gemini, OpenAI, Anthropic, Meta Model API (`https://api.meta.ai/v1`), Ollama, and OpenAI-Compatible | Run opt-in live smoke tests (`SYNAPSE_LIVE_GEMINI_TEST=1`, `SYNAPSE_LIVE_META_TEST=1`) and install Ollama locally when desired | Live cloud calls `BLOCKED_BY_CREDENTIALS` (`allowPaidProviders: false` default); Ollama `BLOCKED_BY_ENVIRONMENT` |
| **Continuous Validation, Provider Matrix & Model Intelligence** | `ProviderValidationService`, `ModelIntelligenceService`, `ModelBenchmarkEngine` (Migration `019`), `IntelligentAgentSelector` (Stage 8.2 foundation), Local API `/api/ai/compatibility` & `/api/ai/intelligence/*`, CLI `synapse models validate` & `synapse intelligence`, plus Stage 8 architecture docs | Run opt-in live validation once credentials/Ollama are provisioned; proceed to Stage 8 Phase 8.1 (`ProviderRouter` unification) | Live paid validation requires `allowPaidProviders: true`, `optInLivePaid: true`, credentials, and verified pricing + `maxCostUsd` |
| **GitHub & CI** | Stage 6.4 (`81751cb`), Stage 7 (`6179db9`), and Stage 7.2 (`26610d5`) published & CI green (Linux + Windows); Stage 7.3 (`handoff/synapse-stage7.3-real-provider-validation`) verified locally and ready for authorized CI push | Push Stage 7.3 branch for remote Linux + Windows CI verification; human PR & merge review | Human approval for PR/merge |

## 2. Explicit Non-Goals (Current Stage)

- **No public tunneling of `LocalApiServer`:** The 66+ loopback routes use a single local session token and MUST NOT be exposed to the internet.
- **No direct push or auto-merge to `main`:** All publications occur on dedicated handoff branches for human review.
- **No automatic installation of host binaries:** Ollama, FFmpeg, and Whisper remain optional host dependencies with diagnostics and fallbacks.
- **No automatic modification of personal Obsidian vaults or global Antigravity config without backup/consent.**
