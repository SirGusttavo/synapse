# Visão Geral do Produto — SYNAPSE

[← Voltar ao README](../README.md)

## O Problema

Agentes de IA modernos conseguem gerar planos e código com rapidez, mas carecem de uma camada operacional confiável quando precisam interagir com arquivos, repositórios Git, múltiplos provedores de modelos e fluxos de trabalho persistentes.

## A Abordagem do SYNAPSE

O SYNAPSE separa claramente **decisão** de **execução**:
- **Modelos e agentes** interpretam objetivos, propõem planos e analisam contexto autorizado.
- **O núcleo do SYNAPSE** aplica políticas *fail-closed*, gerencia orçamentos e permissões, solicita aprovação humana em ações sensíveis, executa operações com isolamento de concorrência, verifica resultados por revisão independente e registra toda a trilha em banco transacional local.

## Principais Capacidades

- **WorkOrders e DAG:** decomposição estruturada de objetivos em tarefas com dependências, checkpoints e recuperação determinística após interrupções.
- **Workspace UI Local:** painel operacional em tempo real via Server-Sent Events (SSE) em `127.0.0.1`.
- **Roteamento Multi-Provedor:** suporte arquitetural a provedores locais e remotos com guarda financeira explícita.
- **Orquestração Multiagente:** estratégias sequencial, paralela, hierárquica, baseada em revisão e por consenso sob governança centralizada.
