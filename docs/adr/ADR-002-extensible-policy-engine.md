# ADR-002 — Modularização do `PolicyEngine` (`OperationPolicyRegistry`) e `.synapse/policy.jsonc` Validado

- **Status:** Aceito e implementado (Etapa 1)
- **Data:** 2026-11-22
- **Contexto:** `src/modules/security/policy-engine.ts` concentrava 866+ linhas com ramificações monolíticas por categoria (`shell`, `file`, `git`), dificultando a adição de futuras categorias/ferramentas (`WorkEngine`, `MemoryStore`, `ProjectRegistry`) sem editar o coração do motor de segurança. Além disso, o produto necessitava de políticas configuráveis por workspace (`.synapse/policy.jsonc`) com validação estrita e garantia absoluta contra escalação de privilégio.

## Decisão

1. **Introduzir `OperationPolicyRegistry` (`src/modules/security/policy-registry.ts`):**
   - Classificadores de operação implementam o contrato `OperationPolicyClassifier` (`id`, `supports`, `classify`, `isMutating?`).
   - Os classificadores nativos (`builtin:shell`, `builtin:file`, `builtin:git`) são registrados via `createDefaultOperationPolicyRegistry()`.
   - Qualquer operação não reivindicada por um classificador registrado falha fechada (*fail-closed*) como `DENIED` (`unmapped_operation`).
   - Novos módulos podem registrar seus próprios classificadores via `policyEngine.registerClassifier(...)` ou injeção de `registry` sem alterar `PolicyEngine`.
2. **Introduzir `PolicyDocumentSchema` e `.synapse/policy.jsonc` (`src/modules/security/policy-config.ts`):**
   - Schema Zod `.strict()` rejeitando propriedades desconhecidas e restringindo `defaultAction` a `"DENIED" | "HUMAN_APPROVAL"`.
   - Erros de sintaxe JSONC, arquivo symlink ou violação de schema disparam `ConfigError` (*fail-closed*) impedindo inicialização insegura do `SynapseRuntime`.
   - Precedência entre `globalPolicy` e `projectPolicy` aplica regra estritamente monotônica **mais restritivo vence** (`DENIED > HUMAN_APPROVAL > CONDITIONAL > AUTO`).
   - **Invariante de não-escalação:** overlays de política podem **apenas endurecer** uma decisão base do kernel/classificador — **jamais relaxar** um `DENIED`, contornar `WorkspaceGuard`/`.env`/flags destrutivas Git ou rebaixar `HUMAN_APPROVAL` obrigatório (ex.: `git.push`, deleção recursiva).
3. **Preservar todas as garantias criptográficas e anti-TOCTOU:**
   - Snapshot `deepFreeze(structuredClone(request))`, marcação simbólica `AUTHORIZED_OPERATION_BRAND`, digest SHA-256 `inputDigest` e `revalidateAuthorized` permanecem inalterados e obrigatórios.

## Consequências

- **Positivas:** `PolicyEngine` reduzido a um orquestrador enxuto, extensível e auditável; suporte seguro a `.synapse/policy.jsonc` pronto para governança multi-projeto.
- **Trade-offs:** Políticas inválidas bloqueiam a inicialização do runtime intencionalmente (comportamento *fail-closed* desejado para segurança).
