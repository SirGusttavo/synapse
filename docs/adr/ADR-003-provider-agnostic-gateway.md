# ADR-003 — Contrato Agnóstico de Provedores (`IAgentProvider`), `provider_state` Opaco e Preservação de `ExecutionResult.data`

- **Status:** Aceito e implementado (Etapa 1)
- **Data:** 2026-11-22
- **Contexto:** Na Fase 3, o contrato `ProviderTurnRequest` exigia `store: false` diretamente no tipo genérico, `AgentConfigSchema` fixava `z.enum(["gemini"])`, etapas de raciocínio eram modeladas como `thought` acopladas ao formato da Gemini Interactions API e o `ToolCallDispatcher` descartava o campo estruturado `ExecutionResult.data`.

## Decisão

1. **Desacoplar `IAgentProvider` e `ProviderTurnRequest` (`src/modules/agent-gateway/types.ts`):**
   - Remover `store: false` do contrato genérico `ProviderTurnRequest`; o modo stateless (`store: false`, sem `previous_interaction_id`) passa a ser encapsulado exclusivamente dentro do `GeminiProvider`.
   - Introduzir `ProviderMetadata` obrigatório em `IAgentProvider`: `id`, `displayName`, `locality` (`"local" | "cloud" | "hybrid"`), `costClass` (`"free" | "low" | "medium" | "high" | "unknown"`) e `capabilities` (`supportsToolCalling`, `supportsStreaming`, `supportsReasoningState`, `maxContextTokens: number | null`). Limites desconhecidos ou variáveis por modelo devem ser `null` (nunca inventados).
   - Relaxar `AgentProviderIdSchema` para `z.string().min(1)` mantendo `"gemini"` como padrão.
2. **Encapsular estado opaco via `ProviderStateProtocolStep` (`type: "provider_state"`):**
   - `GeminiProvider` converte `thought` recebido da Interactions API em `{ type: "provider_state", provider: "gemini", stateType: "thought", payload }` e traduz de volta para `{ type: "thought", ...payload }` ao serializar turnos para o Gemini, ignorando estados pertencentes a outros provedores.
   - `ContextManager` persiste `provider_state` byte-a-byte sem aplicar regex redaction sobre assinaturas criptográficas, mantendo retrocompatibilidade com registros legados `"thought"` no SQLite e omitindo qualquer estado opaco da CLI e dos logs.
3. **Preservar `ExecutionResult.data` sanitizado e limitado:**
   - `ExecutionEngine` aplica `redactValue` sobre `ExecutionResult.data` antes de retornar o resultado.
   - `ToolCallDispatcher` valida, redige defensivamente e limita o tamanho serializado de `data` contra `maxToolResultChars` (sinalizando `dataTruncated: true` quando excedido), preservando o payload estruturado em `function_result.result.data` e em `DispatchedToolCallOutcome.structuredData`.

## Consequências

- **Positivas:** Novos provedores (locais ou nuvem) podem ser adicionados em etapas futuras sem tocar no `AgentLoop`, `ContextManager` ou `AgentGateway`, e ferramentas estruturadas passam a alimentar o raciocínio do agente e futuros consumidores (`WorkEngine`, `ContextBridge`) sem perda de dados nem vazamento de segredos.
- **Trade-offs:** Cada provedor concreto assume responsabilidade por traduzir seu próprio `provider_state` para seu formato de transporte nativo.
