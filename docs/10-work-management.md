# 10 — Gerenciamento de Projetos e Trabalhos (`ProjectRegistry`, `WorkRepository`, `Planner`, `WorkEngine`)

> **Status:** Implementado e validado com testes unitários e de integração (Etapa 2) utilizando projetos sintéticos isolados e provedores simulados. A conexão com projetos externos reais específicos (como o THE CUBE) permanece pendente até a disponibilização explícita de seu diretório e contexto.

---

## 1. Visão Arquitetural da Etapa 2

A Etapa 2 introduz a camada de gerenciamento de trabalho persistente sobre a fundação estabilizada na Etapa 1, preservando **0 ciclos de arquivo/módulo** e reutilizando integralmente `AgentGateway`, `AgentLoop`, `ToolCallDispatcher`, `TaskManager`, `PolicyEngine`, `WorkspaceGuard`, `WorkspaceLock` e `ExecutionEngine`.

```mermaid
flowchart TD
    CLI["CLI (synapse project / synapse work)"]
    Runtime["SynapseRuntime (Composition Root)"]
    ScopeFactory["ProjectExecutionScopeFactory"]

    subgraph Stage2["Camada de Work Management & Contexto"]
        PR["ProjectRegistry"]
        PL["Planner (DeterministicPlanStrategy + Zod/DAG)"]
        MS["MemoryStore (8 categorias + Redactor)"]
        CB["ContextBridge (Selecao + Orcamento)"]
        WE["WorkEngine (Orquestrador)"]
        REC["WorkRecoveryService (Reconciliacao)"]
    end

    subgraph Existing["Execucao & Governanca Existentes (Reutilizadas)"]
        AL["AgentLoop (por projeto)"]
        TCD["ToolCallDispatcher"]
        TM["TaskManager + WorkspaceLock (por projeto)"]
        PE["PolicyEngine + WorkspaceGuard (por projeto)"]
        EE["ExecutionEngine + 21 Tools"]
    end

    DB["SQLite Unico (.synapse/synapse.db, Migrations 001..006)"]

    CLI --> Runtime
    Runtime --> PR
    Runtime --> WE
    WE --> PR
    WE --> PL
    WE --> MS
    WE --> CB
    WE --> REC
    CB --> PR
    CB --> MS
    WE --> ScopeFactory
    ScopeFactory --> AL
    AL --> TCD --> TM --> PE --> EE

    PR --> DB
    MS --> DB
    WE --> DB
    REC --> DB
    TM --> DB
```

---

## 2. Componentes Implementados

### 2.1 `ProjectRegistry` (`src/modules/project-registry/`)
- **Persistência:** Migration `004-projects.ts` (tabela `projects` em SQLite `STRICT`).
- **Operações:** `registerProject`, `getProjectById`, `getProjectOrThrow`, `resolveProjectByPath`, `listProjects`, `updateProject`, `archiveProject`, `deactivateProject`, `activateProject`, `verifyProjectDirectory`, `resolveAuthorizedWorkspace`, `assertPathIsolatedToProject`.
- **Validações e Segurança:**
  - Canoniza `rootPath` com `resolveCanonicalPath`, rejeita caminhos inexistentes, arquivos comuns, bytes nulos, caminhos UNC/dispositivo e links simbólicos/junctions.
  - Valida `.synapse/policy.jsonc` local do projeto em modo *fail-closed* via `loadWorkspacePolicy`.
  - Aplica `redactText`/`redactValue` em `name`, `description` e `metadata` (schema Zod `.strict()` com limites explícitos de chaves e tamanho).
  - **Princípio de menor privilégio:** registrar um projeto **não concede autorização irrestrita**. Toda execução passa pelo escopo isolado do projeto (`ProjectExecutionScopeFactory`) com `allowOutsideWorkspace: false`.

### 2.2 `WorkRepository` (`src/storage/repositories/work-repository.ts`)
- **Persistência:** Migration `005-work-management.ts` no mesmo banco SQLite (`work_items`, `work_tasks`, `work_task_attempts`, `work_events`).
- **Integridade e Concorrência:**
  - Foreign keys ativas (`PRAGMA foreign_keys = ON`) vinculando trabalhos a `projects(id)` e tarefas/tentativas/eventos a `work_items(id)`.
  - Transações explícitas `BEGIN IMMEDIATE` + atualizações condicionais otimistas (*Compare-And-Set*) via `WHERE id = ? AND status = ? AND version = ?`.
  - Validação rígida de dependências obrigatórias antes de transicionar qualquer tarefa para `READY` ou `RUNNING`, com promoção automática atômica de tarefas dependentes quando suas predecessoras concluem.
  - Chaves de idempotência (`UNIQUE`) em `work_task_attempts.idempotency_key` e `work_events.idempotency_key`.

### 2.3 `Planner` (`src/modules/planner/`)
- **Independência de provedor:** contrato `IPlanStrategy` desacoplado do Gemini.
- **Estratégia padrão sem API:** `DeterministicPlanStrategy` (`requiresNetwork: false`) gera planos estruturados com etapas, tarefas independentes e sequenciais, dependências, critérios de aceitação, riscos, requisitos de aprovação, tarefas impossíveis no ambiente atual e lacunas de informação.
- **Validação obrigatória (`validateWorkPlan`):** rejeita texto livre, schemas inválidos (`WorkPlanSchema`), referências a etapas/dependências inexistentes, auto-dependências e ciclos no DAG (DFS).
- **Proteção contra chamadas pagas:** estratégias com `requiresNetwork: true` são bloqueadas por padrão (`allowNetworkStrategies: false`), exigindo opt-in explícito.

### 2.4 `WorkEngine` (`src/modules/work-engine/`)
- **Papel:** orquestrador enxuto do ciclo `CREATE -> PLAN -> VALIDATE -> READY -> EXECUTE -> VERIFY -> COMPLETE` + `PAUSE`, `RESUME`, `BLOCK`, `FAIL`, `CANCEL`.
- **Reutilização real:** executa tarefas via `AgentLoopTaskExecutor`, que resolve o `AgentLoop` isolado do projeto no `ProjectExecutionScopeFactory`, atravessando `ToolCallDispatcher -> TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine`.
- **Falhas de provedor:** nunca marca a tarefa como concluída, registra o motivo (`PROVIDER_UNAVAILABLE`), preserva contexto e estado para retomada posterior e **nunca realiza fallback automático para APIs pagas**.
- **Auditoria:** grava eventos idempotentes em `work_events` e publica no `SynapseEventBus` (`work:event`).

---

## 3. Exemplos Reais de Uso da CLI

Os exemplos abaixo executam comandos reais implementados em `src/cli/commands/work-commands.ts`:

```powershell
# 1. Registrar um projeto local (armazenando o banco SQLite no workspace do SYNAPSE via -w)
node dist/cli/main.js project add "C:\caminho\para\meu-projeto" -n "Meu Projeto" -d "Projeto local" --stack typescript -w "C:\caminho\para\synapse"

# 2. Listar e inspecionar projetos (inclui verificacao de diretorio e policy.jsonc)
node dist/cli/main.js project list -w "C:\caminho\para\synapse"
node dist/cli/main.js project show <projectId> -w "C:\caminho\para\synapse"

# 3. Criar trabalho e gerar plano deterministico (offline, sem API paga)
node dist/cli/main.js work create -p <projectId> -t "Analise inicial" -o "Inspecionar estrutura, documentacao e gerar plano priorizado." --priority HIGH -w "C:\caminho\para\synapse"
node dist/cli/main.js work plan <workId> --constraint read-only -w "C:\caminho\para\synapse"

# 4. Consultar estado, tarefas, relatorio e historico de eventos
node dist/cli/main.js work status <workId> -w "C:\caminho\para\synapse"
node dist/cli/main.js work show <workId> -w "C:\caminho\para\synapse"
node dist/cli/main.js work history <workId> -w "C:\caminho\para\synapse"

# 5. Executar, pausar, retomar, reconciliar ou cancelar
node dist/cli/main.js work run <workId> --max-tasks 1 -w "C:\caminho\para\synapse"
node dist/cli/main.js work pause <workId> --reason "Revisao humana" -w "C:\caminho\para\synapse"
node dist/cli/main.js work resume <workId> --retry-failed -w "C:\caminho\para\synapse"
node dist/cli/main.js work reconcile <workId> <taskId> --decision skip --note "Alteracao ja verificada" -w "C:\caminho\para\synapse"
node dist/cli/main.js work cancel <workId> --reason "Escopo alterado" -w "C:\caminho\para\synapse"
```

---

## 4. Guia de Integração Futura para Projetos Externos

Quando um novo projeto externo real for disponibilizado explicitamente, conecte-o ao SYNAPSE seguindo este procedimento seguro:

1. **Separar o diretório de estado do SYNAPSE do repositório alvo:**
   - Execute os comandos com `-w <dir-do-synapse>` (ou `dbPath` configurado no SYNAPSE) para que `.synapse/synapse.db` seja gravado apenas no workspace do SYNAPSE, sem poluir o repositório alvo.
2. **Registrar o projeto e informar seu diretório:**
   - Execute `synapse project add "<caminho-canonico-do-projeto>" -n "<Nome>" -d "<Descricao>" -w "<dir-do-synapse>"`.
   - O `ProjectRegistry` valida existência, rejeita symlinks/UNC e verifica `.synapse/policy.jsonc` local em modo *fail-closed*.
3. **Validar permissões e política do projeto:**
   - Opcionalmente, adicione uma política restritiva `.synapse/policy.jsonc` no projeto alvo (lembrando: políticas locais só podem endurecer a baseline global, nunca relaxá-la).
   - Execute `synapse project show <projectId> -w "<dir-do-synapse>"` para confirmar `Valido: sim` e a política ativa.
4. **Realizar a primeira leitura do ambiente em modo somente leitura:**
   - Crie um trabalho de diagnóstico (`synapse work create -p <projectId> ...`) e gere o plano com `--constraint read-only` (`synapse work plan <workId> --constraint read-only`).
   - Tarefas com efeitos colaterais são sinalizadas como impossíveis sob `read-only` ou exigem aprovação humana explícita.
5. **Construir o contexto inicial no `MemoryStore`:**
   - Registre instruções do usuário (`USER_INSTRUCTIONS`), visão geral (`PROJECT_OVERVIEW`) e fatos verificados (`OBSERVED`) com `sourceRef` explícito. Nunca registre segredos; o `MemoryStore` aplica `Redactor` antes de gravar.
6. **Associar trabalhos ao projeto e acompanhar histórico:**
   - Cada `WorkItem` referencia `projectId` por foreign key. O histórico completo fica disponível via `synapse work history <workId>` e `synapse audit`.
7. **Garantias de isolamento de dados:**
   - `MemoryStore` e `ContextBridge` filtram estritamente por `projectId` e rejeitam requisições cruzadas (`Cross-project context violation`).
   - `ProjectExecutionScopeFactory` instancia `PolicyEngine`, `WorkspaceGuard`, `FileManager`, `GitManager` e `WorkspaceLock` independentes por projeto com `allowOutsideWorkspace: false`.

---

## 5. Limites Conhecidos da Implementação Atual

- **Planejamento assistido por IA:** o contrato `IPlanStrategy` está pronto e protegido por opt-in (`allowNetworkStrategies: false`), mas apenas `DeterministicPlanStrategy` está implementada nesta etapa.
- **Execução de tarefas reais sem provedor configurado:** `synapse work run` delega ao `AgentLoop` do provedor configurado; sem provedor local/mock ou credencial configurada, o provedor falha de forma segura (sem marcar tarefa como concluída e sem fallback pago).
- **Concorrência entre múltiplos processos OS:** o SQLite utiliza `BEGIN IMMEDIATE`, `PRAGMA busy_timeout = 5000` e CAS otimista (`version`), mas `WorkspaceLock` continua sendo um RWLock em processo Node.js (coordenação de leases multi-processo para daemons permanece fora do escopo da Etapa 2).
- **Projetos externos reais:** a validação com o THE CUBE não foi realizada por ausência de acesso ao repositório no escopo desta etapa; toda validação foi executada com projetos sintéticos isolados.
