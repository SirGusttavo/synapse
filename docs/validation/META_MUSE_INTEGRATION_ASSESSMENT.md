# Meta Muse Ecosystem & Meta Model API — Integration Assessment

> **Status:** `IMPLEMENTED (CONTRACT & MOCK HTTP VERIFIED) / LIVE API BLOCKED_BY_CREDENTIALS (OPT-IN)`
> **Date:** 2026-12-11
> **Adapter:** `src/modules/agent-gateway/providers/meta.provider.ts`

## 1. Product vs. Model Separation (Strict Governance Boundary)

Official Meta developer documentation distinguishes consumer/developer **products** from hosted/open **models**:

| Entity | Classification | Public API Access | SYNAPSE Integration Posture |
| --- | --- | --- | --- |
| **Meta Model API** (`https://api.meta.ai/v1`) | Official public developer API (replaces legacy `api.llama.com`) | **YES** (Bearer `MODEL_API_KEY` / `META_MODEL_API_KEY`) | **IMPLEMENTED** via independent `MetaProvider` over native `fetch` (0 new deps) |
| **Muse** (personal agent product) | Consumer product | No public programmatic API | **EXCLUDED** — private app endpoints are never targeted |
| **Muse Code** | Meta CLI / CI coding agent product | Uses Meta Model API underneath | **SEPARATE TOOL** — SYNAPSE calls the public Model API directly |
| **`muse-wonder-1.0`** | Flagship frontier reasoning & agentic model | **YES** via Meta Model API | **SUPPORTED** in `MetaProvider` + `ModelCatalog` |
| **`muse-wonder-full-1.0`** | Enhanced capacity flagship variant | **NO** — restricted to subscription consumer/power plans | **UNSUPPORTED / BLOCKED_BY_API** — never simulated or scraped |
| **`muse-spark-1.3` / `1.2` / `1.1`** | High-capability multimodal reasoning & tool model | **YES** via Meta Model API | **SUPPORTED** in `MetaProvider` + `ModelCatalog` |
| **`muse-spark-1.3-contributor` / `1.2-contributor`** | Discounted tier granting Meta training rights on user prompts/code | **YES** via Meta Model API | **DISABLED BY DEFAULT** during model discovery (`enabled: false`) to protect code/data privacy; requires explicit user override |
| **`muse-spark-open`** | Open-weight multimodal MoE model (1M context) | Self-hosted (vLLM / SGLang) under Muse Model License | **COMPATIBLE VIA `OpenAICompatibleProvider` / `OllamaProvider`** when locally hosted |
| **`muse-ember-1.1` / `1.0`** | Fast high-volume execution & sub-agent model | **YES** via Meta Model API | **SUPPORTED** in `MetaProvider` + `ModelCatalog` (`524,288` max output tokens on 1.1) |

## 2. Official Meta Model API Surface Verified

- **Base URL:** `https://api.meta.ai/v1` (`DEFAULT_META_BASE_URL = "https://api.meta.ai"` normalized against `/v1` doubling).
- **Authentication:** `Authorization: Bearer <API_KEY>` resolved via `ProviderCredentialResolver`:
  - Primary: OS `CredentialVault` key `provider.meta.api_key` (or pinned `credentialRef` with strict cross-account isolation).
  - Explicit env fallback: `META_MODEL_API_KEY`, `MODEL_API_KEY`, `META_API_KEY`.
- **Public Endpoints:**
  - `POST /v1/chat/completions` (OpenAI-compatible, SSE streaming, tool calling, JSON structured output) — used by `MetaProvider`.
  - `POST /v1/messages` (Anthropic-compatible) — documented alternative surface.
  - `POST /v1/responses` (stateful agentic / reasoning replay) — documented for future stateful continuation.
  - `GET /v1/models` — used by `MetaProvider.listAvailableModels()` and `checkHealth()`.
  - `GET /v1/status` — unauthenticated service health surface (never called while `allowPaidProviders = false`).
  - `POST /v1/files`, `GET /v1/files/{file_id}` — file context uploads (not yet needed for text/tool turns).

## 3. Published Capabilities, Context Windows & Pricing Reference (2026-12)

> **Important SYNAPSE Accounting Rule:** Default `ModelCatalog` entries for `meta/*` intentionally carry `pricing.verified: false` so SYNAPSE classifies billing as `UNKNOWN` and fails closed under USD budgets until the operator verifies/locks a pricing schedule. The table below records published reference rates for operator review only:

| Model ID | Tier | Context Window | Max Output | Multimodal Inputs | Ref. Input / 1M | Ref. Cached / 1M | Ref. Output / 1M | Data Training Policy |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | --- |
| `muse-wonder-1.0` | Standard | 1,048,576 | Unspecified (`null`) | Text, Image, Video, Audio, PDF | \$4.00 | \$0.20 | \$20.00 | Not used for training |
| `muse-spark-1.3` / `1.2` / `1.1` | Standard | 1,048,576 | Unspecified (`null`) | Text, Image, Video, Audio, PDF | \$1.25 | \$0.15 | \$4.25 | Not used for training |
| `muse-spark-1.3-contributor` | Contributor | 1,048,576 | Unspecified (`null`) | Text, Image, Video, Audio, PDF | \$0.10 | \$0.002 | \$0.20 | **Prompts/code used for training** (disabled by default) |
| `muse-ember-1.1` | Standard | 1,048,576 | 524,288 | Text, Image, Video, Audio, PDF | \$0.07 | \$0.002 | \$0.35 | Not used for training |

- **Rate Limits:** Dynamic account-tier RPM (Standard up to ~3,000 RPM; Contributor ~150 RPM) with standard `Retry-After` headers normalized by `error-normalizer.ts`.
- **Regional Data Residency:** Supported globally (including EU compliance options); strict regional residency routing carries a documented ~10% pricing uplift.

## 4. Active Memory & Active Focus — Architectural Assessment for SYNAPSE

- **Active Memory (Meta concept):** Persists cross-session preferences/context so users do not repeat themselves.
  - **SYNAPSE alignment:** Already implemented safely via `MemoryStore` + `ContextBridge` + `ControlledSharedContextBuilder` with **strict project isolation**, **secret redaction**, **provenance**, **explicit invalidation**, and **opt-out (`includeProjectMemories: false`)**. SYNAPSE intentionally rejects silent behavioral tracking or unconsented personal inference.
- **Active Focus (Meta concept):** Keeps an agent persistent on long-horizon goals across errors/constraints via self-correction.
  - **SYNAPSE alignment:** Realized through `WorkOrder` + `WorkEngine` + `MultiAgentOrchestrator` idempotent SQLite checkpoints, `recoverRun()`, `ReviewVerdict` feedback loops, and long-horizon evaluations (`tests/e2e/long-horizon-agent-eval.test.ts`).

## 5. Verification Status

- **Contract & Loopback HTTP Tests (`tests/unit/meta-provider.test.ts`):** **VERIFIED** (auth, HTTPS enforcement, Vault `credentialRef` isolation, `/v1/models` discovery disabling contributor variants, non-streaming tools + reasoning tokens, SSE streaming + chunked tool calls + trailing flush, 401 redaction, 429 `Retry-After`, timeout, cancellation, `allowPaidProviders=false` enforcement, fallback to local Ollama, `AiResourceAccountingService`).
- **Real Meta Cloud Endpoint (`https://api.meta.ai/v1`):** **`BLOCKED_BY_CREDENTIALS`** — opt-in live test (`SYNAPSE_LIVE_META_TEST=1` + `META_MODEL_API_KEY`) is present and skipped by default without user credentials.
