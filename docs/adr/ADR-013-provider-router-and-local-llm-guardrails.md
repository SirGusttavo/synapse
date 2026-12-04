# ADR-013 — Provider Router Local-First e Guardrails de IA no Planner e CommandAnalyzer

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Na Etapa 5, o SYNAPSE integra modelos locais (Ollama e OpenAI-compatible) ao `CommandAnalyzer`, `Planner`, `KnowledgePipeline`, `AudiovisualPipeline` e geração de embeddings. Sem roteamento explícito e guardrails determinísticos, modelos menores podem produzir JSON inválido, tentar suavizar exigências de aprovação ou disparar fallback silencioso para APIs pagas.
- **Decisão:**
  1. Centralizar a seleção de modelos no `ProviderRouter` com perfis de tarefa (`ModelTaskProfile`), verificação real de disponibilidade/capacidades e telemetria real persistida em `model_telemetry`.
  2. Impor `allowPaidProviders = false` por padrão no roteador; quando provedores locais estão offline ou incompatíveis, retornar `DETERMINISTIC_FALLBACK` sem nunca acionar APIs pagas silenciosamente.
  3. Validar 100% das respostas estruturadas via Zod e manter invariantes de segurança fora do controle do modelo: `LlmAssistedPlanStrategy` impede a remoção de `hasSideEffects`/`requiresApproval` em tarefas mutantes e submete o plano ao validador DAG; `LlmAssistedCommandAnalysisStrategy` impede rebaixamento de risco em comandos destrutivos.
- **Consequências:** O sistema aproveita modelos locais quando disponíveis com streaming e cancelamento real, e mantém operação 100% determinística e segura quando offline.
