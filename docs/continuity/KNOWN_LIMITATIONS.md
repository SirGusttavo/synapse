# SYNAPSE — Known Limitations & External Constraints

> Transparent inventory of verified host, protocol, and integration boundaries. Never hide or misrepresent these as live capabilities.

## 1. Host Optional Binaries (Not Installed on Current Windows 11 Machine)

| Binary / Tool | Impact | Fallback / Mitigation |
| --- | --- | --- |
| **Ollama** | Local Ollama model execution unavailable until user installs Ollama | `ProviderRouter` probes health safely and reports unavailable status without crashing |
| **FFmpeg / FFprobe** | Local audio/video transcoding unavailable | `AudiovisualPipeline` surfaces structured diagnostic guidance |
| **Whisper / faster-whisper** | Local speech-to-text unavailable | `WhisperAdapter` degrades cleanly with actionable install instructions |

## 2. Ecosystem Integration Boundaries

- **ChatGPT Real-Time Access:** ChatGPT cannot connect directly to a local STDIO MCP server. Transport uses portable **Handoff Packages** (`synapse handoff keygen|export|verify|import`) with Ed25519 cryptographic signing (schema `v2.0.0`, private keys stored exclusively in OS `CredentialVault`, Vault-HMAC-protected trust store v2). Unsigned `v1.0.0` legacy packages are rejected by default and require explicit opt-in (`allowUnsignedLegacy: true`, tagged `UNVERIFIED_LEGACY`). Remote HTTP MCP for ChatGPT is intentionally deferred until a full OAuth/RBAC/TLS security model is designed and approved.
- **OS Credential Vault on Linux:** Native Windows Credential Manager (`advapi32`) operates on Windows; on Linux/CI, `CredentialVault` reports `unavailable` unless a Linux Secret Service backend or test backend is configured (private Ed25519 signing keys and Vault-HMAC trust store keys require an available OS vault backend).
- **Cloud Provider Cost Telemetry & Live Cloud Adapters (Stage 7):** Official adapters for Google Gemini, OpenAI, and Anthropic are implemented and validated via deterministic HTTP/SSE/tool/429 contract tests; live outbound cloud API calls require explicit `allowPaidProviders: true` and user-configured API keys in `CredentialVault` (or env fallback). Default cloud catalog entries intentionally carry `pricing.verified: false` (`null` USD per 1M tokens) until configured with a verified pricing schedule, so `AiResourceAccountingService` and `ResourceManager` classify unpriced cloud calls honestly as `UNKNOWN` rather than fabricating billing figures.
- **Stage 7 Workspace UI Panel (`PLANNED`):** Stage 7 backend routes (`/api/ai/*`), SSE events (`ai:routed`, `ai:executed`, `orchestration:updated`, `orchestration:handoff`), and CLI commands (`synapse models`, `synapse agents`, `synapse orchestrate`) are implemented and verified; a dedicated interactive multi-agent DAG visualization screen inside the Workspace UI remains planned for a follow-up UI stage.
- **Obsidian Real User Vault:** No personal vault path has been configured by the user. `ObsidianBridge` is validated end-to-end against an isolated temporary test vault; real vault synchronization requires an explicit user-supplied vault path.
- **Antigravity Live Host Registration:** The MCP STDIO server is verified end-to-end using a real child-process STDIO JSON-RPC 2.0 client. Global Antigravity IDE MCP client config is documented as a prepared template and is NOT overwritten without explicit user consent and backup.
- **LocalApiServer Exposure & Operator Binding:** Remains strictly bound to `127.0.0.1` (loopback) with single-use `/auth/exchange` bootstrap token flow and one server-bound `ActorPrincipal` per server instance (default `human-owner`). Independent review of a `RunReceipt` executed directly by `human-owner` intentionally requires a distinct reviewer principal to preserve anti-self-review invariants. The 79+ routes MUST NOT be exposed externally via tunnels.
- **Transient SSE Replay Buffer:** `SseBroker` buffers the latest 500 redacted events in memory for `Last-Event-ID` reconnect replay; across full server restarts or buffer overflows, clients receive `resync_required` and recover authoritative state from SQLite via REST.
- **Windows 11 Non-Admin Startup:** `schtasks /SC ONLOGON` fails with Access Denied without admin elevation; `WindowsStartupManager` automatically falls back to `HKCU\Run` when explicitly requested by the user (never auto-registered during tests or setup).
- **WindowsDesktopAdapter:** Interactive desktop UI automation remains limited compared to browser CDP automation; window inspection redacts sensitive titles and full desktop screenshots require explicit verified HUMAN approval (`HIGH` risk) with append-only audit recording.
- **Opt-In Live Cloud Test:** 1 Vitest test (opt-in live Gemini provider test) stays skipped by default because `allowPaidProviders` defaults to `false` and no live API spend is triggered automatically.
