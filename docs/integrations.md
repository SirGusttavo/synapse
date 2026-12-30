# Integrações e Ecossistema — SYNAPSE

[← Voltar ao README](../README.md)

## Provedores de IA

A camada de execução é agnóstica de provedor e opera em modo *local-first* (`allowPaidProviders: false` por padrão):
- **Execução Local:** Ollama e endpoints compatíveis com API OpenAI em ambiente local.
- **Provedores Remotos (Opt-in):** adaptadores estruturados para Gemini, OpenAI, Anthropic e Meta, sujeitos a configuração explícita de credenciais, políticas de privacidade e limites de orçamento.

## Protocolo MCP (Model Context Protocol)

O SYNAPSE implementa um servidor **MCP sobre STDIO (JSON-RPC 2.0)** sob governança estrita:
- Recusa vinculação a principal `HUMAN` via MCP STDIO.
- Aplica validação de schema, limites de execução e auditoria em todas as chamadas de ferramentas.

## Ecossistema de Conhecimento

- **Obsidian:** sincronização controlada de notas e contexto com sanitização de conteúdo externo.
- **Handoff Packages:** intercâmbio estruturado com verificação criptográfica (Ed25519) e chaves privadas isoladas no cofre do sistema operacional.
