# ADR-019 — Stage 7 AI Intelligence, Multi-Provider Infrastructure & Governed Multi-Agent Orchestration

- **Status:** Accepted
- **Date:** 2026-12-10
- **Stage:** Stage 7 — AI Intelligence, Provider Infrastructure & Multi-Agent Orchestration

## Context

Through Stage 6.4, SYNAPSE established a governed operational core (`WorkEngine`, `WorkOrderOrchestrator`, `HandoffLedgerService`, `ActorRegistry`, `ApprovalCenter`, `ContextBridge`, `ResourceManager`, `CredentialVault`, `AuditService`, `Redactor`, `PromptInjectionGuard`), local-first `ProviderRouter`, and adapters for Gemini (non-streaming, env-only), Ollama, and generic OpenAI-compatible endpoints. However, SYNAPSE lacked:

1. Unified multi-provider adapters for Google Gemini, OpenAI, Anthropic, and Ollama sharing one streaming, health, credential-resolution, retry, and rate-limit contract.
2. A structured `ModelCatalog` and multi-mode `ModelRouter` supporting all 9 operational routing strategies (`AUTO`, `PREFERRED_PROVIDER`, `PREFERRED_MODEL`, `LOCAL_FIRST`, `COST_OPTIMIZED`, `QUALITY_OPTIMIZED`, `LOW_LATENCY`, `PRIVACY_FIRST`, `MANUAL`) with deterministic scoring and fallback chains.
3. Persistent per-request AI token/cost/quota/concurrency accounting that honestly separates `FREE_LOCAL`, verified `KNOWN`, and `UNKNOWN` costs without fabricating prices.
4. A single `AiExecutionEngine` preventing agents from bypassing routing, budgets, or `allowPaidProviders` policies.
5. An operational `AgentRegistry` (with specialized `Architect`, `Developer`, `Researcher`, `Analyst`, `Reviewer`, and `Coordinator` profiles) and a stateful `MultiAgentOrchestrator` with DAG execution, controlled shared context, idempotent checkpoints, independent `ReviewVerdict` enforcement, and `WorkOrder` integration.

## Decision

1. **Zero New Production Dependencies:** Implement OpenAI (`/v1/chat/completions`, `/v1/embeddings`, `/v1/models`, SSE streaming) and Anthropic (`/v1/messages`, `/v1/models`, SSE streaming) adapters over Node.js native `fetch` + `AbortSignal`, while upgrading the existing `@google/genai`-based `GeminiProvider`, `OllamaProvider`, and `OpenAICompatibleProvider` to share a single `IAgentProvider` contract with optional `streamInteraction`, `checkHealth`, `listAvailableModels`, and `generateEmbeddings` capabilities plus unified `ProviderCredentialResolver` (CredentialVault-first, optional explicit env fallback).
2. **Acyclic Module Boundaries:**
   - Pure domain contracts reside in `src/kernel/stage7-types.ts` (zero outgoing imports).
   - Provider adapters, `ProviderCredentialResolver`, `ProviderRegistry`, and enhanced `AgentGateway` (jittered backoff, `Retry-After` handling, streaming, request cancellation) reside in `src/modules/agent-gateway/`.
   - `ModelCatalog`, `ModelSelector`, `ModelRouter`, `ModelFallbackEngine`, `AiResourceAccountingService`, and `AiExecutionEngine` reside in `src/modules/ai-intelligence/` (depending only on `agent-gateway`, `autonomy`, `security`, `audit`).
   - `AgentRegistry`, `ControlledSharedContextBuilder`, `GovernedAgentRuntime`, and `MultiAgentOrchestrator` reside in `src/modules/multi-agent/` (depending on `agent-gateway`, `ai-intelligence`, `audit`, `autonomy`, `context-bridge`, `handoff-ledger`, `project-registry`, `security`, `work-engine`, `work-order-orchestrator`).
3. **Append-Only Persistence (Migration `018`):** Add `model_catalog`, `ai_execution_accounting`, `agent_profiles`, `orchestration_runs`, `orchestration_checkpoints`, and `orchestration_handoffs` tables without modifying Migrations `001`–`017`.
4. **Non-Negotiable Safety Invariants Preserved:**
   - `allowPaidProviders` remains `false` by default; neither `ModelRouter`, `ModelFallbackEngine`, nor `MultiAgentOrchestrator` may silently fall back to paid providers or relax policy.
   - `PRIVACY_FIRST` strictly restricts selection to `LOCAL_PRIVATE` models even when `allowPaidProviders` is `true`.
   - Every specialized agent binds to a server-verified non-HUMAN `ActorPrincipal` in `ActorRegistry`; agents cannot elevate scopes, self-approve `HIGH`/`CRITICAL` actions, or self-review their own `RunReceipt`s.
   - Upstream agent outputs are always passed through `Redactor` and `PromptInjectionGuard` and marked untrusted in downstream prompts.

## Consequences

- **Positive:** SYNAPSE gains end-to-end provider-agnostic AI execution and governed multi-agent orchestration while preserving 0 module cycles, 0 kernel outgoing imports, 0 new runtime dependencies, and full auditability.
- **Trade-offs & Limitations:** Live calls to cloud APIs (Gemini, OpenAI, Anthropic) require explicit `allowPaidProviders: true` and user-supplied credentials in `CredentialVault` or env; automated CI suites run deterministic contract/adapter tests while real cloud tests remain strictly opt-in.
