# SYNAPSE — Stage 6.3 Phase 1 Remediation Report (P0 Security Blockers)

> **Status:** IMPLEMENTED AND VERIFIED (all 8 P0 blockers remediated and verified)
> **Data:** 2026-12-09
> **Branch:** `handoff/synapse-continuity-20261204`
> **Auditoria de Origem:** `docs/continuity/STAGE_6_3_ARCHITECTURAL_AUDIT.md`

---

## 1. Resumo Executivo

Todos os **8 bloqueadores críticos de segurança (P0-1 a P0-8)** identificados na auditoria Stage 6.3 foram corrigidos na causa raiz, sem enfraquecer controles existentes, preservando `0` ciclos de arquivo, `0` ciclos de módulo e `0` imports saindo de `src/kernel/`.

Adicionalmente, foi aplicada a correção de causa raiz de performance no Windows identificada na auditoria (`WindowsCredentialManagerBackend` com detecção lazy e cacheada de PowerShell), eliminando ~15–20s de overhead em comandos CLI sequenciais e zerando timeouts sem inflar limites do Vitest.

---

## 2. Matriz de Remediação (P0-1 a P0-8)

| ID | Causa Raiz Original | Remediação Aplicada | Arquivos Principais | Teste de Regressão | Status |
| --- | --- | --- | --- | --- | --- |
| **P0-1** | `GET /` emitia `Set-Cookie: synapse_session` e `<meta name="synapse-csrf">` sem autenticação prévia. | Removida emissão de sessão/CSRF em `GET /` (agora retorna `401` sem cookie nem tokens). Implementado bootstrap single-use `GET/POST /auth/exchange?token=...` com TTL, `timingSafeEqual`, consumo atômico e `302 /`. `synapse ui` abre `bootstrapUrl`. | `src/modules/local-api/security.ts`, `src/modules/local-api/server.ts`, `src/cli/commands/ui-command.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-1`), `tests/security/local-api-security.test.ts`, 3 testes E2E Chromium | **IMPLEMENTED AND VERIFIED** |
| **P0-2** | `POST /api/approvals/:id/decide` confiava em `body.decidedBy`; UI enviava `"human-operator"` (quebrando HIGH/CRITICAL); `POST /api/works/:w/tasks/:t/approve` chamava `workEngine.approveTask()` pulando o `ApprovalCenter`. | `LocalApiServer` vincula cada request a um `ActorPrincipal` resolvido server-side via `ActorRegistry` (`boundActorId`, padrão `"human-owner"`). `decidedBy`/`actor` divergentes no JSON retornam `403`. UI removida do envio de `decidedBy`. `/tasks/:id/approve\|deny` roteiam obrigatoriamente pelo `ApprovalCenter.decide()`. `WorkEngine.approveTask()` bloqueia bypass direto quando `ApprovalCenter` está ativo. | `src/modules/local-api/server.ts`, `src/modules/local-api/routes.ts`, `src/modules/workspace-ui/views-ops.ts`, `src/modules/work-engine/engine.ts`, `src/runtime/runtime.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-2 & P0-3`) | **IMPLEMENTED AND VERIFIED** |
| **P0-3** | `ApprovalCenter.revalidateAndConsume()` possuía `0` chamadores em produção (`src/`); `WorkEngine.runWork()` checava eventos `APPROVAL_GRANTED`. | `WorkEngine` recebe `ApprovalCenter` via `setApprovalCenter()`, cria aprovações com `computeWorkTaskApprovalPayloadDigest()` e chama `revalidateAndConsume()` imediatamente antes de executar cada tarefa aprovada, bloqueando tamper pós-aprovação, expiração e replay. | `src/modules/work-engine/engine.ts`, `src/modules/work-engine/index.ts`, `src/runtime/runtime.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-2 & P0-3`) | **IMPLEMENTED AND VERIFIED** |
| **P0-4** | `ComputerUseGateway` aceitava booleano `approvedByHuman` do cliente HTTP, permitia `openSession()` ampliar `allowedDomains`, incluía `127.0.0.1`/`localhost` por padrão e pulava checagem pós-redirect quando `approvedByHuman=true`. | Removidos `127.0.0.1`/`localhost` da `DEFAULT_DOMAIN_POLICY`. Adicionada proteção SSRF/metadados/IPs privados em `guards.ts` e `intersectAllowedDomains()` em `openSession()`. Removido `approvedByHuman` dos schemas HTTP e do gateway; substituído por `approvalId` consumido via `ApprovalCenter` ou `approvePendingAction()` (estritamente `HUMAN` via `ActorRegistry`, TTL, digest e uso único). Validação pós-redirect nunca é ignorada para destinos bloqueados/SSRF/domínio diferente. | `src/storage/repositories/computer-use-repository.ts`, `src/modules/computer-use/guards.ts`, `src/modules/computer-use/gateway.ts`, `src/modules/local-api/routes-stage5.ts`, `src/runtime/runtime.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-4`), `tests/security/computer-use-security.test.ts` | **IMPLEMENTED AND VERIFIED** |
| **P0-5** | `.synapse/handoff-trust-store.json` era JSON sem assinatura e ausente dos padrões sensíveis do `WorkspaceGuard` (gravável sob `AUTO`). | Adicionado `handoff-trust-store.json` a `SENSITIVE_BASENAME_PATTERNS` e `SENSITIVE_CONFIG_PATTERNS` no `WorkspaceGuard` (`DENIED` para todas as operações de arquivo). Implementada assinatura HMAC-SHA256 (`version: 2`, chave `handoff.truststore.hmac.v1` no `CredentialVault`) com fail-closed (`isTampered()`) em caso de adulteração ou remoção do HMAC. | `src/modules/security/workspace-guard.ts`, `src/modules/security/credential-vault.ts`, `src/modules/handoff-package/signing-keys.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-5`), `tests/security/handoff-crypto.test.ts` | **IMPLEMENTED AND VERIFIED** |
| **P0-6** | `AgentGateway`, `AgentLoop` e `WorkEngine` contornavam `ProviderRouter` e ignoravam `allowPaidProviders: false`, mantendo `"gemini"` hardcoded. | `AgentGateway.generateInteraction()` agora bloqueia com `PolicyDeniedError` qualquer provedor `cloud` ou `costClass !== "free"` quando `allowPaidProviders` é `false` (padrão fail-closed). `ProviderManager` sincroniza `setDefaultProvider`/`unregisterProvider` no `AgentGateway`. `AgentLoop`, `ProjectExecutionScopeFactory` e `AgentLoopTaskExecutor` roteiam via `ProviderRouter`. | `src/modules/agent-gateway/gateway.ts`, `src/modules/agent-gateway/provider-manager.ts`, `src/modules/agent-gateway/agent-loop.ts`, `src/modules/work-engine/agent-task-executor.ts`, `src/runtime/project-scope.ts`, `src/runtime/runtime.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-6`), `tests/unit/agent-gateway.test.ts`, `tests/integration/agent-loop.test.ts` | **IMPLEMENTED AND VERIFIED** |
| **P0-7** | Rotas mutantes críticas da `LocalApiServer` (Vault, Computer Use policy, Windows Startup, daemon `EXECUTE`, `allowPaidProviders`, `POST /api/media/process-file`) não exigiam `HUMAN`, não auditavam nem validavam `WorkspaceGuard`. | Criados `authorizeApiMutation()` e `recordApiMutationAudit()` centralizados em `local-api/security.ts`. Rotas `HIGH`/`CRITICAL` exigem principal `HUMAN` + `approve:high_risk` e gravam trilha no `AuditService`. Chaves internas reservadas (`handoff.ed25519.*`, `handoff.truststore.*`) bloqueadas no `/api/vault/credentials`. `AudiovisualPipeline.processLocalMediaFile()` impõe `WorkspaceGuard`. | `src/modules/local-api/security.ts`, `src/modules/local-api/routes.ts`, `src/modules/local-api/routes-stage4.ts`, `src/modules/local-api/routes-stage5.ts`, `src/modules/audiovisual/pipeline.ts`, `src/runtime/runtime.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-7`) | **IMPLEMENTED AND VERIFIED** |
| **P0-8** | `SynapseMcpServer` reimplementava `file.*` e `git.*` diretamente fora de `FileManager`, `GitManager` e `PolicyEngine`. | `synapse.file.list`/`read`/`search` delegados ao `FileManager` (bloqueio de hardlink `nlink > 1`, leitura limitada por `fd`, recusa de binários). `synapse.git.status`/`diff`/`log` delegados ao `GitManager` + `buildSafeGitGlobalArgs()` + `inspectGitRepository()` + `--no-ext-diff --no-textconv` (bloqueando `.git/config` malicioso). `PolicyEngine.evaluate()` aplicado centralmente às tools MCP (incluindo `synapse.verify.run` e `.synapse/policy.jsonc`). | `src/modules/security/policy-engine.ts`, `src/modules/mcp-server/server.ts`, `src/runtime/runtime.ts` | `tests/security/stage6-3-p0-remediation.test.ts` (`P0-8`), `tests/integration/mcp-stdio.test.ts` | **IMPLEMENTED AND VERIFIED** |

---

## 3. Evidências de Validação da Fase 1

Todas as verificações foram executadas localmente na branch `handoff/synapse-continuity-20261204` após a conclusão das 8 correções P0:

| Gate | Comando | Resultado |
| --- | --- | --- |
| Format | `npm run format` | **PASS** (269 arquivos formatados) |
| Typecheck | `npm run typecheck` | **PASS** (`0` erros) |
| Lint | `npm run lint` (`biome check .`) | **PASS** (`269` arquivos, `0` erros, `0` warnings) |
| Dependency Audit | `node scripts/audit-deps.mjs` | **PASS** (`filesScanned: 208`, `fileCycles: []`, `moduleCycles: []`, `kernelOutgoing: []`) |
| Production Build | `npm run build` | **PASS** (`tsc -p tsconfig.json`) |
| Full Test Suite | `npm test` (Vitest, standalone) | **PASS** (`56/56` arquivos, `182 passed \| 1 opt-in skipped`, `0` falhas, `0` timeouts, `124.56s`) |

**Conclusão do Gate da Fase 1:** Nenhum dos 8 bloqueadores P0 permanece vulnerável. Autorizada a transição para a **Fase 2 — P1 Architectural Remediation**.
