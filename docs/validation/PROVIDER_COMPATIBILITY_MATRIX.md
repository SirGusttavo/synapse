# SYNAPSE — Provider Compatibility Matrix

> **Honest Status Legend:**
> - `VERIFIED` — Tested end-to-end against real local/loopback wire transport or deterministic runtime contract with passing automated assertions.
> - `PARTIAL` — Supported via fallback shim or subset of protocol features; gaps documented explicitly.
> - `UNSUPPORTED` — Not supported by the adapter or underlying provider surface.
> - `BLOCKED_BY_CREDENTIALS` — Adapter implemented and contract-tested via mock HTTP; live cloud wire test requires user API keys + `allowPaidProviders: true`.
> - `BLOCKED_BY_ENVIRONMENT` — Local daemon/binary not installed on audited Windows host (verified via loopback HTTP emulator).
> - `NOT_TESTED` — Not yet exercised in automated validation.

## 1. Cross-Provider Capability & Governance Matrix (6 Adapters)

| # | Capability | Gemini (`gemini.provider.ts`) | OpenAI (`openai.provider.ts`) | Anthropic (`anthropic.provider.ts`) | Meta (`meta.provider.ts`) | Ollama (`ollama.provider.ts`) | OpenAI-Compatible (`openai-compatible.provider.ts`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **Authentication** | `VERIFIED` (Vault/Env) | `VERIFIED` (Vault/Env Bearer) | `VERIFIED` (Vault/Env `x-api-key`) | `VERIFIED` (Vault/Env Bearer) | `VERIFIED` (Local loopback; no key) | `VERIFIED` (Optional Vault Bearer) |
| 2 | **Model Discovery (`/models`)** | `PARTIAL` (Catalog defaults; no live list call) | `VERIFIED` (`GET /v1/models` mock) | `VERIFIED` (`GET /v1/models` mock) | `VERIFIED` (`GET /v1/models` loopback; disables contributor) | `VERIFIED` (`GET /api/tags` + `/api/show` loopback) | `VERIFIED` (`GET /v1/models` loopback) |
| 3 | **Request Normalization** | `VERIFIED` | `VERIFIED` (Coalesced assistant/tool turns) | `VERIFIED` (Coalesced user/assistant blocks; omits empty `system`) | `VERIFIED` (Coalesced assistant/tool turns) | `VERIFIED` (Coalesced turns) | `VERIFIED` (Coalesced turns; `/v1` normalized) |
| 4 | **Response Normalization** | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` (`model_output` before `function_call`) | `VERIFIED` |
| 5 | **Streaming** | `PARTIAL` (Non-streaming API + Gateway chunk shim) | `VERIFIED` (Native SSE + flush) | `VERIFIED` (Native SSE + `event: error` handling) | `VERIFIED` (Native SSE + flush) | `VERIFIED` (Native NDJSON + flush) | `VERIFIED` (Native SSE + flush + real usage) |
| 6 | **Tool Calling** | `VERIFIED` | `VERIFIED` (Multi-tool + streamed args) | `VERIFIED` (Multi-tool `tool_use`/`tool_result`) | `VERIFIED` (Multi-tool + streamed args) | `VERIFIED` (Chat tool calls) | `VERIFIED` (Chat tool calls) |
| 7 | **Structured Output (JSON)** | `VERIFIED` (Zod post-validation) | `VERIFIED` (Zod + JSON extraction) | `VERIFIED` (Zod + JSON extraction) | `VERIFIED` (Zod + JSON extraction) | `VERIFIED` (`format: "json"` + Zod) | `VERIFIED` (Zod + JSON extraction) |
| 8 | **Context Limits Enforcement** | `VERIFIED` (`ModelSelector` + `ContextBridge`) | `VERIFIED` | `VERIFIED` | `VERIFIED` (1M Muse context) | `VERIFIED` | `VERIFIED` |
| 9 | **Token Usage Tracking** | `VERIFIED` (incl. thought tokens) | `VERIFIED` (incl. reasoning tokens) | `VERIFIED` (`input + output`) | `VERIFIED` (incl. reasoning tokens) | `VERIFIED` (`prompt_eval_count` / `eval_count`) | `VERIFIED` (`stream_options.include_usage`) |
| 10 | **Cost Accounting** | `VERIFIED` (Honest `UNKNOWN` / `KNOWN` fail-closed) | `VERIFIED` (Honest `UNKNOWN` / `KNOWN`) | `VERIFIED` (Honest `UNKNOWN` / `KNOWN`) | `VERIFIED` (Honest `UNKNOWN` / `KNOWN`) | `VERIFIED` (`FREE_LOCAL` local / `UNKNOWN` remote) | `VERIFIED` (`FREE_LOCAL` local / `UNKNOWN` remote) |
| 11 | **Timeout (`AbortSignal.timeout`)** | `VERIFIED` (Gateway timeout) | `VERIFIED` (`AbortSignal.any`) | `VERIFIED` (`AbortSignal.any`) | `VERIFIED` (`AbortSignal.any`) | `VERIFIED` | `VERIFIED` |
| 12 | **Controlled Retry (Jittered)** | `VERIFIED` (No retry after partial stream chunk) | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 13 | **Rate Limiting (`429` + `Retry-After`)** | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 14 | **Cancellation (`AbortSignal`)** | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 15 | **Provider Health (`ProviderRegistry`)** | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 16 | **Circuit Breaker (3 failures / 429)** | `VERIFIED` (1 outcome/logical request) | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 17 | **Cross-Provider Fallback** | `VERIFIED` (Respects `MANUAL` & `allowPaidProviders`) | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 18 | **Credential Isolation (`credentialRef`)** | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` (No secrets) | `VERIFIED` |
| 19 | **Remote / Local Classification** | `VERIFIED` (`cloud`) | `VERIFIED` (`cloud`) | `VERIFIED` (`cloud`) | `VERIFIED` (`cloud`) | `VERIFIED` (`local` loopback / `hybrid` remote) | `VERIFIED` (`local` loopback / `hybrid` remote) |
| 20 | **Error Normalization & Redaction** | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` | `VERIFIED` |
| 21 | **Embeddings Endpoint** | `UNSUPPORTED` (not implemented on adapter) | `VERIFIED` (`POST /v1/embeddings`) | `UNSUPPORTED` (Anthropic offers no native embeddings API) | `UNSUPPORTED` (not documented on Meta Model API) | `VERIFIED` (`/api/embed` + `/api/embeddings` fallback) | `VERIFIED` (`POST /v1/embeddings`) |
| 22 | **Live External Endpoint Run** | `BLOCKED_BY_CREDENTIALS` (1 opt-in test skipped) | `BLOCKED_BY_CREDENTIALS` | `BLOCKED_BY_CREDENTIALS` | `BLOCKED_BY_CREDENTIALS` (1 opt-in test skipped) | `BLOCKED_BY_ENVIRONMENT` (Ollama not installed on host) | `BLOCKED_BY_ENVIRONMENT` (No external local server running) |

## 2. Open-Weight & Third-Party Ecosystem Compatibility (via Existing Adapters)

Because SYNAPSE maintains a provider-agnostic `IAgentProvider` contract and `OpenAICompatibleProvider` / `OllamaProvider`, the following 2026 model ecosystems work without adding vendor SDK dependencies:

| Ecosystem | Representative 2026 Models | Connection Path in SYNAPSE | Governance Notes |
| --- | --- | --- | --- |
| **Alibaba / Qwen** | Qwen4-Max, Qwen3.8, Qwen4-35B, Qwen2.5-Coder | `OllamaProvider` (local) or `OpenAICompatibleProvider` (DashScope/vLLM) | Local runs `FREE_LOCAL` + `LOCAL_PRIVATE`; remote requires `allowRemote` + `https://` + `allowPaidProviders` |
| **DeepSeek** | DeepSeek-V4 Pro, DeepSeek-V4.1 Flash, R1 derivatives | `OllamaProvider` (distills) or `OpenAICompatibleProvider` (`https://api.deepseek.com/v1`) | Classified as remote/cloud when non-loopback; fail-closed USD budget until pricing verified |
| **Moonshot / Kimi** | Kimi K3.1 Pro, Kimi K2.7 Code (1M+ context) | `OpenAICompatibleProvider` | Remote HTTPS + `allowPaidProviders: true` required |
| **Mistral** | Mistral Large 4, Mistral Medium 3.5 | `OllamaProvider` (open weights) or `OpenAICompatibleProvider` | Supports local privacy-first or EU-hosted remote HTTPS |
| **Meta Open Weights** | Muse Spark Open, Llama 4 / Llama 3.1 | `OllamaProvider` or vLLM/SGLang via `OpenAICompatibleProvider` | Distinct from hosted Meta Model API (`MetaProvider`) |
| **NVIDIA / Microsoft** | Nemotron 3.5 (Bolt 74B, Super VL), Phi-4 SLMs | `OllamaProvider` or NIM via `OpenAICompatibleProvider` | Ideal for `LOCAL_FIRST`, `PRIVACY_FIRST`, and `LOW_LATENCY` profiles |

## 3. Evidence Suites

- [provider-compatibility-matrix.test.ts](../../tests/integration/provider-compatibility-matrix.test.ts)
- [meta-provider.test.ts](../../tests/unit/meta-provider.test.ts)
- [stage7-providers-and-routing.test.ts](../../tests/unit/stage7-providers-and-routing.test.ts)
- [stage7-audit-remediation.test.ts](../../tests/security/stage7-audit-remediation.test.ts)
