# ADR-005 — Escopo de Execução Isolado por Projeto (`ProjectExecutionScopeFactory`)

- **Status:** Aceito e implementado (Etapa 2)
- **Data:** 2026-11-22
- **Contexto:** Na Etapa 1, `SynapseRuntime` vinculava `PolicyEngine`, `FileManager`, `GitManager`, `TaskManager` (`WorkspaceLock`) e `AgentLoop` a um único `workspaceDir`. Com a introdução do `ProjectRegistry` multi-projeto, um trabalho do Projeto A jamais pode acessar arquivos, contexto ou locks do Projeto B, nem o banco SQLite do SYNAPSE pode poluir o diretório dos projetos gerenciados.

## Decisão

1. **Separar o workspace de estado do SYNAPSE do `rootPath` de cada projeto:**
   - O banco SQLite único permanece em `<synapseWorkspace>/.synapse/synapse.db` (protegido por DACLs NTFS / `0o700`), nunca sendo criado dentro dos repositórios registrados.
2. **Introduzir `ProjectExecutionScopeFactory` (`src/runtime/project-scope.ts`):**
   - Para cada projeto ativo validado por `ProjectRegistry.resolveAuthorizedWorkspace(projectId)`, a fábrica constrói um escopo isolado reutilizando **integralmente** as classes existentes:
     - `PolicyEngine` vinculado exclusivamente ao `canonicalRootPath` do projeto com `allowOutsideWorkspace: false` e fusão *most-restrictive wins* entre política global e `.synapse/policy.jsonc` do projeto;
     - `FileManager` e `GitManager` confinados a `canonicalRootPath`;
     - `TaskManager` com `WorkspaceLock` próprio do projeto;
     - `ToolCallDispatcher` e `AgentLoop` vinculados a esse `TaskManager`.
   - Os escopos compartilham apenas os repositórios SQLite, `AuditService`, `SynapseEventBus` e `AgentGateway`.
3. **Inversão de dependência para evitar ciclos:**
   - `WorkEngine` e `AgentLoopTaskExecutor` vivem em `src/modules/work-engine/` e recebem o resolvedor `ProjectAgentLoopResolver` por injeção no `SynapseRuntime`, mantendo **0 ciclos de módulo**.

## Consequências

- **Positivas:** Isolamento físico e lógico comprovado entre projetos (tentativas de escape do Projeto A para o Projeto B são bloqueadas por `PolicyEngine`/`WorkspaceGuard` e auditadas como `DENIED`), sem duplicar `AgentLoop`, `ExecutionEngine` ou `PolicyEngine`.
- **Trade-offs:** Cada projeto ativo mantém uma instância leve em memória de suas ferramentas e trava `WorkspaceLock` durante a vida do `SynapseRuntime`.
