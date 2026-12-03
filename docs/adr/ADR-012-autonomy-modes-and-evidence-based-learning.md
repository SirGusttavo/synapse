# ADR-012 — Modos de Autonomia Governados e Aprendizagem Baseada em Evidências

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Etapa 4 — Autonomous Operations & Knowledge Intelligence

## Contexto

Conceder operação contínua em segundo plano traz dois riscos distintos: (a) execução não supervisionada contornando políticas de segurança ou incorrendo em custos de API paga; (b) ilusão de aprendizado ao marcar competências como dominadas apenas porque conteúdos foram coletados pelo radar.

## Decisão

1. Introduzir três modos explícitos (`OBSERVE`, `PREPARE`, `EXECUTE`) avaliados pelo `AutonomyGovernance` em conjunto com o `ResourceManager` (`allowPaidProviders: false` por padrão), garantindo que nenhum modo de autonomia possa enfraquecer `PolicyEngine`, `WorkspaceGuard` ou `ApprovalCenter`.
2. Posicionar o orquestrador `AutonomousKnowledgeRadar` em módulo próprio (`src/modules/knowledge-radar/`) acima de `autonomy`, `research-engine`, `knowledge-pipeline`, `learning-intelligence` e `briefing`, preservando 0 ciclos de dependência.
3. Separar rigorosamente no `LearningIntelligenceEngine` o estado `IDENTIFIED` (material analisado) dos estados `EVALUATED` e `DEMONSTRATED` (comprovados via avaliação de exercícios), disparando revisões adaptativas auditáveis (`learning_adaptations`) quando o desempenho fica abaixo do limiar.

## Consequências

- **Positivas:** autonomia auditável, segura por padrão (`OBSERVE`, zero fallback pago) e progresso educacional honesto e rastreável.
- **Limitações conhecidas:** avaliação de exercícios usa rubrica determinística por conceitos/profundidade por padrão; correção semântica assistida por LLM local permanece como extensão opcional futura.
