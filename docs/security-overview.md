# Visão de Segurança e Governança — SYNAPSE

[← Voltar ao README](../README.md)

## Defesa em Profundidade (5 Portões)

Toda ação solicitada por um agente atravessa cinco controles obrigatórios no servidor:

1. **Identidade Server-Side:** principais (`HUMAN` vs. `AGENT`) são resolvidos no servidor, nunca confiando em campos enviados pelo cliente.
2. **Capacidades Tipadas:** princípio do menor privilégio; agentes não podem conceder ou elevar suas próprias permissões.
3. **Políticas e Confinamento:** `PolicyEngine` (*fail-closed*), `WorkspaceGuard` (proteção contra *path traversal*, symlinks e *hardlinks*) e controle de concorrência por caminho.
4. **Aprovação Humana:** operações `HIGH` e `CRITICAL` exigem aprovação humana explícita vinculada por digest SHA-256 e *nonce* de uso único.
5. **Sanitização e Auditoria:** redação automática de segredos, proteção contra *prompt injection* em conteúdos externos e registro *append-only* em SQLite.
