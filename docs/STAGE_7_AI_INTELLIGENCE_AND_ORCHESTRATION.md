# SYNAPSE — Stage 7: AI Intelligence, Provider Infrastructure & Multi-Agent Orchestration

> **ADR Reference:** [ADR-019](adr/ADR-019-stage7-ai-intelligence-and-multi-agent-orchestration.md)
> **Persistence:** SQLite Migration `018` (`src/storage/migrations/018-stage7-ai-orchestration.ts`)
> **Production Dependencies Added:** `0` (native Node.js `fetch`, `AbortSignal`, `ReadableStream`, `node:crypto`, `node:sqlite`, plus existing `@google/genai`, `zod`, `commander`, `pino`).

---

## 1. End-to-End Request Architecture

```mermaid
flowchart TD
    REQ["User / API / CLI Request"] --> ORCH["MultiAgentOrchestrator (src/modules/multi-agent)"]
    ORCH -->|"Assess complexity, risk & strategy"| DAG["Validated DAG (cycle, maxAgents, maxHandoffDepth)"]
    DAG -->|"Create/Link WorkOrder & WorkItem"| LEDGER["HandoffLedgerService + WorkEngine"]
    DAG -->|"Mutating / HIGH risk gate"| APPR["ApprovalCenter (HUMAN-Only)"]
    DAG -->|"Bounded parallel/sequential batch"| RT["GovernedAgentRuntime"]
    RT -->|"Verify active non-HUMAN ActorPrincipal"| ACTOR["ActorRegistry"]
    RT -->|"Bounded project context + injection quarantine"| CTX["ControlledSharedContextBuilder -> ContextBridge"]
    RT -->|"Uniform governed AI call"| AI["AiExecutionEngine (src/modules/ai-intelligence)"]
    AI -->|"Deterministic 9-mode selection"| ROUTER["ModelRouter + ModelSelector + ModelCatalog"]
    AI -->|"Budget, RPM, concurrency, allowPaidProviders"| ACC["AiResourceAccountingService -> ResourceManager"]
    AI -->|"Retry + Retry-After + Streaming + Cancel"| GW["AgentGateway + ProviderRegistry"]
    GW --> GEM["GeminiProvider"]
    GW --> OAI["OpenAIProvider"]
    GW --> ANT["AnthropicProvider"]
    GW --> OLL["OllamaProvider / OpenAICompatibleProvider"]
    RT -->|"RunReceipt + Independent ReviewVerdict"| LEDGER
    AI -->|"Redacted audit + SQLite accounting"| AUDIT["AuditService + ai_execution_accounting"]
```

---

## 2. Provider Infrastructure (`src/modules/agent-gateway/`)

All providers implement the unified `IAgentProvider` contract (`generateInteraction`, optional `streamInteraction`, `checkHealth`, `listAvailableModels`, `generateEmbeddings`):

| Provider | Adapter File | Auth / Resolution | Streaming | Embeddings | Verification Status |
| --- | --- | --- | --- | --- | --- |
| **Google Gemini** | `providers/gemini.provider.ts` | `ProviderCredentialResolver` (Vault `provider.gemini.api_key` -> `GEMINI_API_KEY`) | Unified `streamInteraction` | Cataloged | Implemented; deterministic unit/contract verified; live API strictly opt-in |
| **OpenAI** | `providers/openai.provider.ts` | `ProviderCredentialResolver` (Vault `provider.openai.api_key` -> `OPENAI_API_KEY`) | Native SSE + `stream_options.include_usage` + tool calls | `/v1/embeddings` | Implemented; full HTTP/SSE/tool/429 contract tests verified; live API opt-in |
| **Anthropic** | `providers/anthropic.provider.ts` | `ProviderCredentialResolver` (Vault `provider.anthropic.api_key` -> `ANTHROPIC_API_KEY`) | Native Anthropic SSE (`text_delta`, `input_json_delta`, `message_delta`) | N/A | Implemented; full HTTP/SSE/tool/429 contract tests verified; live API opt-in |
| **Ollama** | `providers/ollama.provider.ts` | Local loopback (`127.0.0.1:11434`) | Native NDJSON + `streamInteraction` | `/api/embed` + fallback | Implemented; mocked local integration verified (Ollama binary not installed on host) |
| **OpenAI-Compatible** | `providers/openai-compatible.provider.ts` | Optional Vault `credentialRef` | SSE + `stream_options.include_usage` + `streamInteraction` | `/v1/embeddings` | Implemented; `/v1` normalization fixed and verified |

### Key Controls
- **`ProviderCredentialResolver` (`providers/credential-resolver.ts`):** Resolves credentials Vault-first using `vault.hasCredential(key)` SQLite metadata guard before invoking OS vault subprocesses, never returns or logs raw secrets.
- **Error & Rate-Limit Normalization (`providers/error-normalizer.ts`):** Maps HTTP statuses (`401`, `403`, `408`, `429`, `5xx`), network errors, timeouts, and aborts into `NormalizedProviderErrorCode`, parsing `Retry-After` headers (capped at 5 min) and redacting sensitive strings.
- **`AgentGateway` (`gateway.ts`) & `ProviderRegistry` (`provider-registry.ts`):** Central `allowPaidProviders` fail-closed enforcement, jittered exponential backoff honoring `Retry-After`, active request cancellation (`cancelRequest`, `cancelAllRequests`), and `ProviderHealthSnapshot` cooldown state (`HEALTHY`, `DEGRADED`, `RATE_LIMITED`, `UNAVAILABLE`, `UNCONFIGURED`).

---

## 3. Model Intelligence (`src/modules/ai-intelligence/`)

- **`ModelCatalog` / `ModelRegistry` (`model-catalog.ts`):** Stores model families, capabilities (tool calling, streaming, structured output, reasoning, vision, audio, embeddings, context windows), privacy class (`LOCAL_PRIVATE` vs `CLOUD_STANDARD`), verified/unverified pricing (cloud defaults stay `null`/`verified: false` unless explicitly configured), persisted in SQLite `model_catalog` and merged dynamically with `ProviderRegistry.discoverModels`.
- **`ModelHealthTracker`:** Tracks per-`(providerId, modelId)` call volume, failures, rolling average latency, and cooldown windows.
- **`ModelSelector`, `ModelRouter`, and `ModelFallbackEngine` (`model-selector.ts`):** Deterministic candidate scoring with lexical tie-breaking across all **9 routing modes**:
  1. `AUTO` — adapts to explicit `complexity` (`LOW`/`MEDIUM`/`HIGH`) or profile defaults, balancing capability, locality, quality, and health.
  2. `PREFERRED_PROVIDER` — prioritizes specified provider with policy-compliant fallback.
  3. `PREFERRED_MODEL` — prioritizes specified model with policy-compliant fallback.
  4. `LOCAL_FIRST` — strictly prefers local free models over cloud models.
  5. `COST_OPTIMIZED` — prefers `FREE_LOCAL`, then lowest verified USD cost; treats unpriced `UNKNOWN` models conservatively.
  6. `QUALITY_OPTIMIZED` — prefers highest `qualityTier` (`FRONTIER > HIGH > STANDARD > BASIC`), reasoning, and context window.
  7. `LOW_LATENCY` — prefers fastest `speedTier` and lowest measured `averageLatencyMs`.
  8. `PRIVACY_FIRST` — strictly restricts candidates to `LOCAL_PRIVATE` even when `allowPaidProviders === true`.
  9. `MANUAL` — pins exact `(providerId, modelId)` with zero fallback.

---

## 4. AI Resource & Cost Accounting & AI Execution Engine

- **`AiResourceAccountingService` (`ai-resource-accounting.ts`):**
  - Integrates with `ResourceManager` (`allowPaidProviders`, `allowedProviders`, `maxDailyTokens`, `autoPauseOnLimit`, `recordUsage`).
  - Enforces pre-flight token budgets (`maxTokensPerExecution`), USD cost budgets (`maxCostUsdPerExecution`), per-provider RPM quotas (`maxProviderRequestsPerMinute`), and concurrency slots (`maxConcurrentAiCalls`).
  - Persists every completed, fallback-succeeded, failed, and cancelled request in SQLite `ai_execution_accounting` with explicit `costStatus` (`FREE_LOCAL` | `KNOWN` | `UNKNOWN`) — never fabricating unknown cloud prices.
- **`AiExecutionEngine` (`ai-execution-engine.ts`):**
  - Single governed invocation path (`execute`, `stream`, `cancel`, `cancelAll`).
  - On retryable failures (`RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, `NETWORK`, `TIMEOUT`), skips sibling models on the failing provider and fails over to the next policy-compliant model in `ModelFallbackEngine`, recording failure accounting and redacted `AuditService` telemetry.

---

## 5. Agent System & Multi-Agent Orchestration (`src/modules/multi-agent/`)

### Specialized Agent Templates (`AgentRegistry`)
Every agent is persisted in `agent_profiles` and bound to a server-verified **non-HUMAN** `ActorPrincipal` in `ActorRegistry`. Roles confer **zero implicit privileges**; HUMAN-only scopes (`approve:high_risk`, `admin:actors`, `approval.decide.high_risk`) are strictly rejected.

| Agent ID | Role | Actor Principal | Actor Kind | Primary Responsibilities |
| --- | --- | --- | --- | --- |
| `agent-coordinator` | `COORDINATOR` | `synapse-agent-coordinator` | `IMPLEMENTER_AGENT` | Decomposes goals, coordinates DAGs, records `RunReceipt`, consolidates deliverables |
| `agent-architect` | `ARCHITECT` | `synapse-agent-architect` | `IMPLEMENTER_AGENT` | Analyzes architecture, module boundaries, technical risks & design evolution |
| `agent-developer` | `DEVELOPER` | `synapse-agent-developer` | `IMPLEMENTER_AGENT` | Scoped engineering implementation & verification within workspace policy |
| `agent-researcher` | `RESEARCHER` | `synapse-agent-researcher` | `IMPLEMENTER_AGENT` | Grounded technical research with explicit provenance |
| `agent-analyst` | `ANALYST` | `synapse-agent-analyst` | `IMPLEMENTER_AGENT` | Structures findings, prioritizes risks and decision matrices |
| `agent-reviewer` | `REVIEWER` | `synapse-agent-reviewer` | `REVIEWER_AGENT` | Independent critical review & `ReviewVerdict` submission (distinct from producers) |

### Controlled Shared Context (`ControlledSharedContextBuilder`)
- Pulls project-isolated memories and hybrid knowledge exclusively via `ContextBridge.buildContextWithKnowledge(...)` within `agent.contextRequirements.maxChars`.
- Passes upstream outputs strictly along declared DAG `dependsOn` edges.
- Runs `Redactor` + `PromptInjectionGuard` (`scanForPromptInjection`) on every upstream artifact; `HIGH`-severity injections are **quarantined** (`injectionBlocked: true`) and never forwarded verbatim; clean artifacts are labeled `[UNTRUSTED UPSTREAM AGENT ARTIFACT — VALIDATE BEFORE ACTING]` with SHA-256 digest and model provenance.

### Operational Flow — First Complete Scenario (Section 11)

```mermaid
sequenceDiagram
    participant U as Operator / API
    participant O as MultiAgentOrchestrator
    participant A as Architect + Researcher (Parallel)
    participant N as Analyst
    participant R as Independent Reviewer
    participant C as Coordinator
    participant L as HandoffLedger & WorkOrder

    U->>O: "Analise a arquitetura de um projeto, identifique problemas e apresente uma proposta de evolução."
    O->>L: Create WorkOrder + linked WorkItem (IN_PROGRESS)
    par Parallel Investigation Stage
        O->>A: Architect (structure) & Researcher (evidence) via AiExecutionEngine
    end
    A-->>O: Redacted & injection-checked handoffs + checkpoints
    O->>N: Analyst structures prioritized findings & proposal
    N-->>O: Redacted handoff + checkpoint
    O->>R: Independent Reviewer audits proposal (distinct REVIEWER_AGENT)
    R-->>O: VERDICT: APPROVED / CHANGES_REQUESTED
    O->>C: Coordinator consolidates verified final deliverable
    O->>L: Record RunReceipt (coordinator) + ReviewVerdict (reviewer)
    L-->>U: Persisted OrchestrationRun + WorkOrder + Accounting + Audit
```

### Orchestration Strategies, Autonomy & Failure Recovery
- **Strategies:** `SEQUENTIAL`, `PARALLEL`, `HIERARCHICAL`, `REVIEW_BASED`, `CONSENSUS` (all tested end-to-end).
- **Guardrails:** DFS delegation cycle detection, `maxAgents`, `maxHandoffDepth`, duplicate-execution lock, per-run circuit breaker, and cancellation propagation.
- **Autonomy Levels (`OBSERVE`, `ASSIST`, `SUPERVISED`, `AUTONOMOUS`):** Orchestration cannot self-elevate autonomy; any side-effect/mutating node pauses in `WAITING_APPROVAL` with a real `ApprovalCenter` request requiring verified `HUMAN` approval, and `HIGH`/`CRITICAL` `WorkOrder`s escalate to `ESCALATED_TO_HUMAN`.
- **Checkpoints & Recovery:** Every node writes idempotent records to `orchestration_checkpoints`. `recoverRun(runId)` skips already-`COMPLETED` nodes (zero duplicate replay), resets `RUNNING`/`FAILED`/`SKIPPED` nodes, and revalidates/consumes verified human approvals via `ApprovalCenter.revalidateAndConsume`.

---

## 6. Operational Surfaces (Local API & CLI)

- **Loopback Local API (`127.0.0.1` only, `src/modules/local-api/routes-stage7.ts`):**
  - `GET /api/ai/providers/health`, `GET /api/ai/models`, `POST /api/ai/models/route`, `GET /api/ai/usage`, `GET /api/ai/agents`
  - `GET|POST /api/ai/orchestrations`, `GET /api/ai/orchestrations/:id`, `POST /api/ai/orchestrations/:id/cancel`, `POST /api/ai/orchestrations/:id/recover`
  - SSE events forwarded by `SseBroker`: `ai:routed`, `ai:executed`, `orchestration:updated`, `orchestration:handoff`.
- **CLI (`src/cli/commands/stage7-commands.ts`):**
  - `synapse models list`, `synapse models route <profile>`
  - `synapse agents list`
  - `synapse orchestrate run <objective> --project <id>`, `synapse orchestrate list`, `synapse orchestrate show <runId>`

---

## 7. Honest Status & Limitations

| Capability | Status | Evidence / Boundary |
| --- | --- | --- |
| Provider Infrastructure (`Gemini`, `OpenAI`, `Anthropic`, `Ollama`, `OpenAI-Compatible`, `ProviderCredentialResolver`, `ProviderRegistry`, `AgentGateway`) | **IMPLEMENTED AND VERIFIED (Contract/Unit)** | Verified with deterministic HTTP/SSE/tool/429 contract tests; live cloud API calls require explicit `allowPaidProviders: true` + user credentials and remain strictly opt-in. |
| Model Intelligence (`ModelCatalog`, `ModelSelector`, 9-mode `ModelRouter`, `ModelFallbackEngine`, `ModelHealthTracker`) | **IMPLEMENTED AND VERIFIED** | All 9 modes, determinism, `allowPaidProviders` fail-closed, and `PRIVACY_FIRST` verified in `tests/unit/stage7-providers-and-routing.test.ts`. |
| AI Resource & Cost Accounting & `AiExecutionEngine` | **IMPLEMENTED AND VERIFIED** | Verified in `tests/integration/stage7-execution-and-resources.test.ts` (SQLite persistence, budgets, RPM, concurrency, fallback, cancellation, honest `UNKNOWN` cost). |
| Specialized Agent System & `MultiAgentOrchestrator` (5 strategies + Section 11 scenario + checkpoints + security) | **IMPLEMENTED AND VERIFIED** | Verified in `tests/e2e/stage7-multi-agent-orchestration.test.ts` and `tests/security/stage7-orchestration-security.test.ts` including restart durability. |
| Dedicated Stage 7 Workspace UI Panel | **PLANNED** | Backend REST + SSE routes are live and verified; dedicated UI view for live multi-agent DAG visualization can be added in a subsequent UI iteration. |
| Live Cloud Billing Tariffs | **OPT-IN / USER-CONFIGURED** | Default cloud models intentionally carry `verified: false` / `null` USD rates until configured with a verified pricing schedule to avoid fabricated cost numbers. |
