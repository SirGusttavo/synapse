# ADR-008 — Segurança da Local API (`127.0.0.1`) e Observabilidade via SSE

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Etapa 3 — Operational Workspace & Local Intelligence

## Contexto

Expor o `SynapseRuntime` via HTTP local abre vetores clássicos contra serviços `localhost`: *DNS rebinding*, CSRF originado por abas de sites externos, vazamento de credenciais em payloads de erro e exposição direta do SQLite. Além disso, a interface precisava refletir mudanças de estado de execução, aprovações e auditoria em tempo real sem polling agressivo.

## Decisão

1. **Bind estrito em `127.0.0.1`:** `LocalApiServer` nunca escuta em `0.0.0.0`.
2. **Validação de `Host` e `Origin`:** toda requisição (API e assets) valida `Host` contra `127.0.0.1:<porta>` / `localhost:<porta>` e `Origin` (quando presente) contra a mesma origem exata.
3. **Autenticação em duas modalidades:**
   - Navegador: cookie `synapse_session` (`HttpOnly; SameSite=Strict; Path=/`) emitido apenas ao servir o shell HTML + header obrigatório `X-Synapse-CSRF` em toda operação mutável (`POST`/`PATCH`/`DELETE`), comparado com `crypto.timingSafeEqual`.
   - Programática/CLI: `Authorization: Bearer <sessionToken>`.
4. **Cabeçalhos defensivos e redaction:** `Content-Security-Policy` (`script-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, limite de 256 KB por corpo JSON, validação Zod `.strict()` e `redactText()` sobre erros.
5. **Observabilidade via SSE (`GET /api/events/stream`):** `SseBroker` assina o `SynapseEventBus` (`execution:progress`, `work:event`, `project:updated`, `memory:updated`, `provider:updated`, `approval:updated`, `audit:recorded`) com *heartbeat* periódico e redaction antes do envio.

## Consequências

- **Positivas:** bloqueia acessos não autenticados, *DNS rebinding* e CSRF cross-site (verificado em `tests/security/local-api-security.test.ts`), mantendo atualizações em tempo real nativas no navegador (`EventSource`) sem depender de WebSockets externos.
- **Limitações conhecidas:** tokens de sessão são efêmeros por processo (`synapse ui`); reiniciar o servidor exige recarregar a aba do navegador para renovar o cookie `HttpOnly` e o token CSRF.
