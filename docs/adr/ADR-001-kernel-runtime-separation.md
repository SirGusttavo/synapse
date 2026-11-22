# ADR-001 — Separação entre `src/kernel/`, `src/runtime/` e `src/modules/git-validators/`

- **Status:** Aceito e implementado (Etapa 1)
- **Data:** 2026-11-22
- **Contexto:** Auditoria técnica profunda da Fase 0 identificou três acoplamentos estruturais na base herdada das Fases 1–3:
  1. `src/core/` misturava contratos puros (`types.ts`, `errors.ts`, `events.ts`) com o *composition root* (`runtime.ts`), gerando ciclo de módulo `core <-> modules/*`.
  2. `src/modules/security/policy-engine.ts` importava validadores Git diretamente de `src/modules/git-manager/preflight.ts`, enquanto `git-manager` importava `security/*`, formando ciclo `security <-> git-manager`.
  3. `src/storage/migrations/001-initial.ts` importava `002-agent-sessions.ts` enquanto `002` importava o tipo `Migration` de `001`, formando ciclo de arquivo `001 <-> 002`.

## Decisão

1. **Separar `src/kernel/` (contratos puros) de `src/runtime/` (*composition root*):**
   - `src/kernel/` contém apenas `types.ts`, `errors.ts`, `events.ts`, `contracts.ts`, `version.ts` e `index.ts`, com **zero importações** de `config`, `storage`, `modules`, `runtime` ou `cli`.
   - `src/runtime/` contém `SynapseRuntime`, responsável exclusivo por instanciar e conectar implementações concretas.
   - `src/index.ts` reexporta ambos, preservando 100% de compatibilidade da API pública.
2. **Extrair `src/modules/git-validators/`:**
   - Validadores puros (`assertSafeGitRef`, `assertSafeCloneUrl`, `detectDangerousLocalConfigEntries`, `assertSafeGitPathsWithInspector`) residem em `src/modules/git-validators/` dependendo **unicamente** de `src/kernel/`.
   - A inspeção de caminhos de workspace é injetada via contrato `WorkspacePathInspector` definido em `src/kernel/contracts.ts`, quebrando definitivamente o ciclo `security <-> git-manager`.
   - `src/modules/git-manager/preflight.ts` mantém reexportações compatíveis e endurece o diretório `CONTROLLED_EMPTY_HOOKS_DIR` por usuário + `enforceRestrictiveDirectoryPermissions`.
3. **Centralizar migrations em `src/storage/migrations/index.ts` + `types.ts`:**
   - Remove o ciclo `001 <-> 002`, padroniza o registro ordenado `ALL_MIGRATIONS` e habilita `003-session-indexes.ts`.

## Consequências

- **Positivas:** Grafo estático de dependências de `src/` torna-se estritamente acíclico (**0 ciclos de arquivo e 0 ciclos de módulo**), viabilizando a entrada de módulos da Etapa 2 (`ProjectRegistry`, `WorkEngine`, `MemoryStore`, `ContextBridge`) sem contaminar o núcleo.
- **Trade-offs:** Pequeno ajuste nos caminhos internos de importação (`core/` -> `kernel/` ou `runtime/`), totalmente transparente para consumidores externos de `src/index.ts`.
