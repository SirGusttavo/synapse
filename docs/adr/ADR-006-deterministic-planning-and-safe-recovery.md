# ADR-006 — Planejamento Determinístico Offline-First e Recuperação Sem Reexecução Cega

- **Status:** Aceito e implementado (Etapa 2)
- **Data:** 2026-11-22
- **Contexto:** O SYNAPSE precisa planejar trabalhos mesmo sem acesso a APIs pagas, impedir que respostas textuais não estruturadas virem planos executáveis e garantir que uma queda no meio de uma tarefa não duplique operações com efeitos colaterais ao retomar.

## Decisão

1. **Contrato `IPlanStrategy` + `DeterministicPlanStrategy` como padrão offline:**
   - `Planner` utiliza `DeterministicPlanStrategy` (`requiresNetwork: false`) por padrão e bloqueia qualquer estratégia com `requiresNetwork: true` salvo opt-in explícito (`allowNetworkStrategies: true`).
   - Todo plano — independentemente da estratégia — passa obrigatoriamente por `validateWorkPlan` (Zod `.strict()` + verificação de referências + detecção de ciclos DAG via DFS).
2. **Distinção rigorosa entre recuperação de estado e repetição de execução (`WorkRecoveryService`):**
   - Ao recuperar um trabalho após queda, tentativas `RUNNING` são encerradas como `INTERRUPTED` e chamadas `agent_tool_calls` em `IN_PROGRESS` são marcadas `INDETERMINATE`.
   - Tarefas **somente leitura** (`hasSideEffects === false`) sem tool calls `INDETERMINATE` retornam com segurança para `READY`, preservando o histórico de tentativas.
   - Tarefas com **efeitos colaterais** (`hasSideEffects === true`) ou tool calls `INDETERMINATE` **nunca** são reexecutadas automaticamente: transicionam para `WAITING_APPROVAL` (`reconciliationRequired: true`) e colocam o trabalho em `BLOCKED` até decisão humana explícita via `reconcileTask` (`retry | skip | fail | cancel`).
3. **Sem fallback silencioso para APIs pagas:**
   - Falhas de provedor encerram a tentativa como `FAILED` (`PROVIDER_UNAVAILABLE`, `retryable: true`) e pausam o trabalho (`PAUSED`) sem trocar de provedor nem marcar a tarefa como concluída.

## Consequências

- **Positivas:** Operação previsível e auditável sem custos ocultos de API; impossibilidade de repetição automática silenciosa de mutações incertas após falha de processo.
- **Trade-offs:** Tarefas mutáveis interrompidas exigem um passo explícito de reconciliação humana (`synapse work reconcile`) antes de retomar.
