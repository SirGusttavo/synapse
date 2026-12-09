# SYNAPSE — Stage 6.3: Pre-Merge Architectural Audit

> **Status:** FINAL — READ-ONLY ANALYTICAL AUDIT (zero source/test/git mutations performed)
> **Data da Auditoria:** 2026-12-08
> **Branch Auditada:** `handoff/synapse-continuity-20261204`
> **Commit Auditado (`HEAD`):** `cae7c8b8190780c495972b3338ba7fa04e38635b`
> **Versão do Pacote:** `synapse` `0.3.0` (TypeScript ESM, Node.js `>=22.13.0`)
> **Veredito de Prontidão para Merge:** **`C. NOT READY — ARCHITECTURAL OR SECURITY BLOCKERS`**

---

## 1. Resumo Executivo

A auditoria técnica da Stage 6.3 inspecionou integralmente o estado real do repositório SYNAPSE no commit `cae7c8b8190780c495972b3338ba7fa04e38635b`, cobrindo arquitetura de camadas e acoplamento (208 arquivos TypeScript, 51.613 LOC, 32 módulos, 16 migrations SQLite), uniformidade de segurança em 15 componentes, rastreamento de ponta a ponta dos 5 fluxos críticos de integração, qualidade de código/testes e prontidão real de produto em 15 áreas funcionais.

### Diagnóstico Central

O SYNAPSE construiu uma base arquitetural disciplinada em suas primitivas isoladas:
- **Grafo acíclico e kernel puro verificados:** `node scripts/audit-deps.mjs` confirma `0` ciclos de arquivo, `0` ciclos entre os 32 módulos e `0` imports saindo de `src/kernel/`.
- **Qualidade estática excelente:** `npm run typecheck`, `npm run lint` (`biome check .`, 268 arquivos) e `npm run build` passam com `0` erros, `0` warnings, `0` usos de `any`, `0` `@ts-ignore`/`@ts-expect-error`, `0` chamadas `console.*` e apenas **4 dependências de produção** (`@google/genai`, `commander`, `pino`, `zod`).
- **CI verde em Linux e Windows:** GitHub Actions Run `47398276996` (`cae7c8b`) concluiu com `success` nos 3 jobs (`Static Quality`, `Test & Build (ubuntu-latest)` e `Test & Build (windows-latest)`).

**Contudo, a evolução acelerada das Etapas 1 a 6.2 produziu 8 bloqueadores críticos (P0) de segurança, governança e invariante de custo, além de 14 lacunas de alta severidade (P1) em integração, ciclo de vida e resiliência.** O problema estrutural dominante é a **falta de uniformidade entre os pontos de entrada**: proteções fortes existem em módulos isolados (`PolicyEngine`, `ExecutionEngine`, `GitManager`, `FileManager`, `ApprovalCenter`, `ProviderRouter`, `ActorRegistry`), mas são **contornadas, desconectadas ou reimplementadas sem proteção** em outros pontos de entrada (`LocalApiServer`, `SynapseMcpServer`, `ComputerUseGateway`, `WorkEngine`/`AgentLoop`, `SynapseDaemon`).

Os principais bloqueadores verificados diretamente em código são:
1. **`P0-1` — Vazamento não autenticado de sessão e CSRF em `GET /`:** qualquer processo/agente local que faça `GET http://127.0.0.1:4789/` recebe o cookie `synapse_session` e o meta-tag `synapse-csrf`, obtendo acesso administrativo total às 66+ rotas da `LocalApiServer`.
2. **`P0-2` — Aprovação `HUMAN` forjável via API e quebrada na UI + bypass total do `ApprovalCenter`:** `POST /api/approvals/:id/decide` confia em `body.decidedBy` (forjando `"human-owner"`), enquanto a própria Workspace UI envia `"human-operator"` (não registrado no `ActorRegistry`, **quebrando aprovações `HIGH`/`CRITICAL` legítimas com `403`**); ademais, `POST /api/works/:workId/tasks/:taskId/approve` chama `workEngine.approveTask()` direto, pulando todo o `ApprovalCenter`.
3. **`P0-3` — `ApprovalCenter.revalidateAndConsume()` é código morto em produção:** possui **0 chamadores** em `src/`; `WorkEngine.runWork()` checa eventos `APPROVAL_GRANTED` em vez de revalidar digest, expiração e uso único.
4. **`P0-4` — `ComputerUseGateway` aceita booleano `approvedByHuman` do cliente + cadeia para `127.0.0.1`:** rotas HTTP aceitam `approvedByHuman` direto do JSON, `openSession()` sobrescreve `allowedDomains` globais, `127.0.0.1`/`localhost` vêm permitidos por padrão (encadeando com `P0-1`) e `approvedByHuman` ignora até domínios bloqueados após redirect.
5. **`P0-5` — Trust Store Ed25519 gravável sob política `AUTO`:** `.synapse/handoff-trust-store.json` é JSON sem assinatura/HMAC e está ausente dos padrões protegidos do `WorkspaceGuard`, permitindo que um agente com `file.edit` (`AUTO`) injete chaves confiáveis ou limpe o replay ledger.
6. **`P0-6` — `WorkEngine`/`AgentLoop`/`AgentGateway` contornam `ProviderRouter` e violam `allowPaidProviders: false`:** `AgentLoopTaskExecutor` fixa `defaultProviderId = "gemini"`, e `AgentGateway` não verifica `allowPaidProviders`; com `GEMINI_API_KEY` no ambiente, execuções de `WorkEngine` disparam chamadas pagas mesmo com `allowPaidProviders: false`.
7. **`P0-7` — `LocalApiServer` sem RBAC/escopos contorna `PolicyEngine`, `ApprovalCenter` e `AuditService` nas 66+ rotas mutantes:** incluindo escrita/remoção no `CredentialVault` (chaves Ed25519), alteração de política do `ComputerUseGateway`, persistência de startup no Windows (`schtasks`/`HKCU\Run`), modo `EXECUTE` do daemon e leitura arbitrária de arquivos fora do workspace via `POST /api/media/process-file`.
8. **`P0-8` — `SynapseMcpServer` reimplementa Git e File fora de `GitManager`/`FileManager`/`PolicyEngine`:** `synapse.git.status`/`diff`/`log` omitem `buildSafeGitGlobalArgs()`, `inspectGitRepository()` e `--no-ext-diff --no-textconv` (expondo RCE via `.git/config` malicioso), e `synapse.file.read` omite checagem de hardlink (`nlink > 1`) e leitura limitada por `fd`, além de o servidor MCP ignorar completamente `.synapse/policy.jsonc`.

**Decisão:** A branch **`handoff/synapse-continuity-20261204` NÃO está pronta para merge na `main` (`C. NOT READY`)**. Todos os 8 bloqueadores P0 (e, fortemente recomendado, o pacote P1 de ciclo de vida, segurança e reconexão de conhecimento/telemetria) devem ser corrigidos e revalidados antes de abrir Pull Request para revisão humana.

---

## 2. Estado do Repositório (Verificado ao Vivo em 2026-12-08)

| Propriedade | Valor Verificado |
| --- | --- |
| Caminho do repositório | `C:\Users\user\Downloads\synapse` |
| Branch ativa | `handoff/synapse-continuity-20261204` |
| `HEAD` local | `cae7c8b8190780c495972b3338ba7fa04e38635b` |
| `origin/handoff/synapse-continuity-20261204` | `cae7c8b8190780c495972b3338ba7fa04e38635b` (sincronizada, 0 ahead / 0 behind) |
| `main` local | `13ca922e1858561a3c9fc1e2cf3e972c1558efd3` (`HEAD` está **13 commits à frente**, 0 atrás) |
| `origin/main` | `5619d449710dee3247cc66fc590918c536a8f27a` (`HEAD` está **71 commits à frente**, 0 atrás) |
| Working tree (pré-relatório) | 100% limpo (`0` modificações rastreadas ou não rastreadas antes da criação deste documento) |
| GitHub Actions (commit `cae7c8b`) | Run `47398276996` — `completed` / `success` (`Static Quality`, `Test & Build (ubuntu-latest)`, `Test & Build (windows-latest)`) |
| Backup pré-auditoria (fora do repo) | `C:\Users\user\Downloads\synapse-backups\pre-stage6.3-20261208\synapse-backup-20261208-170245.bundle` (`git bundle verify` PASS) |

### Verificações Locais Executadas na Auditoria

| Verificação | Comando | Resultado | Observações |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | **PASS** (`27.06s`) | `tsc -p tsconfig.typecheck.json --noEmit` |
| Lint | `npm run lint` | **PASS** (`7.43s`) | `biome check .` — 268 arquivos, 0 erros, 0 warnings |
| Auditoria de arquitetura | `node scripts/audit-deps.mjs` | **PASS** (`0.63s`) | `208` arquivos, `0` ciclos de arquivo, `0` ciclos de módulo, `0` kernel outgoing |
| Build de produção | `npm run build` | **PASS** (`26.16s`) | `tsc -p tsconfig.json` |
| Suíte completa (sob contenção paralela de CPU) | `npm test` (rodado em paralelo com `tsc`/`build`/subagentes) | **51/55 arquivos PASS** (`171 passed \| 1 skipped`); **4 timeouts de `30000ms`** | Timeouts em `cli.test.ts`, `git-manager.test.ts`, `memory-cli.test.ts`, `work-cli.test.ts` |
| Re-execução limpa dos 4 arquivos | `npx vitest run tests/integration/{cli,git-manager,memory-cli,work-cli}.test.ts` | **3/4 PASS** (`git-manager` `25.56s`, `cli` `25.29s`, `memory-cli` `17.64s`); `work-cli` timeout `30000ms` (`37.20s` sob carga dos 4 workers) | Expõe margem estreita contra `testTimeout: 30000` em `vitest.config.ts:7` |
| Re-execução isolada `work-cli.test.ts` | `npx vitest run tests/integration/work-cli.test.ts --testTimeout=90000` | **PASS** (`14.67s`) | Confirma ausência de bug funcional no teste e evidencia lentidão de startup no Windows (ver `P2-4`) |

> **Nota sobre divergência de `main` local vs `origin/main`:** `main` local (`13ca922`) está 58 commits à frente de `origin/main` (`5619d44`) — o que corresponde às entregas das Etapas 1–5 consolidadas localmente antes da branch Stage 6 (`handoff/synapse-continuity-20261204`, 13 commits à frente de `main` local e 71 à frente de `origin/main`). Nenhuma alteração foi feita em `main` ou no histórico Git.

---

## 3. Arquitetura Encontrada

### 3.1 Inventário Estrutural

| Camada | Diretório | Escopo Verificado |
| --- | --- | --- |
| **Kernel** | `src/kernel/` | Tipos de domínio (`types.ts`, `work-types.ts`, `stage3-types.ts`, `stage4-types.ts`, `stage5-types.ts`, `stage6-types.ts`), hierarquia de erros, `SynapseEventBus`, logger Pino, contratos de processo e state machines. **0 imports externos** (pureza 100% preservada). |
| **Config** | `src/config/` | Schemas Zod e loader (`.synapse/config.json`, `allowPaidProviders: false` por padrão). |
| **Storage** | `src/storage/` | `node:sqlite` nativo (WAL + FTS5), **16 migrations numeradas (`001`–`016`)**, 15 repositórios transacionais. |
| **Modules** | `src/modules/` | **32 módulos desacoplados** com grafo estritamente acíclico (`fileCycles: []`, `moduleCycles: []`). |
| **Runtime** | `src/runtime/` | Composition root (`SynapseRuntime`, 1.141 linhas, 54 campos públicos) e `ProjectExecutionScopeFactory` (escopo isolado por projeto). |
| **CLI** | `src/cli/` | Comandos Commander (`program.ts` + `commands/{work,memory,daemon,stage6,ui}-commands.ts`). |

### 3.2 Mapa de Acoplamento (Fan-In / Fan-Out dos 32 Módulos)

- **Maior Fan-In (módulos mais reutilizados):** `security` (`23`), `agent-gateway` (`9`), `autonomy` (`8`), `project-registry` (`7`), `audit` (`5`), `execution-engine` (`5`), `work-engine` (`5`), `knowledge-pipeline` (`4`), `memory-store` (`4`), `handoff-ledger` (`3`).
- **Maior Fan-Out (orquestradores / bordas):** `local-api` (`10`), `knowledge-radar` (`8`), `command-analyzer` (`7`), `mcp-server` (`7`), `system-diagnostics` (`7`), `work-engine` (`6`), `obsidian-bridge` (`5`), `audiovisual` (`4`), `handoff-package` (`4`).
- **Módulos folha (Fan-In `0`, apenas borda/CLI/runtime):** `file-manager`, `git-manager`, `shell-manager`, `workspace-ui`, `mcp-server`, `handoff-package`, `obsidian-bridge`, `knowledge-radar`.

### 3.3 Diagrama da Arquitetura Real Encontrada

```mermaid
flowchart TD
    subgraph Entrypoints["Pontos de Entrada (Interfaces)"]
        CLI["CLI Commander (src/cli)"]
        UI["Workspace UI SPA (src/modules/workspace-ui)"]
        API["LocalApiServer 127.0.0.1 (src/modules/local-api)"]
        MCP["SynapseMcpServer STDIO (src/modules/mcp-server)"]
        DAEMON["SynapseDaemon & Scheduler (src/modules/autonomy)"]
    end

    subgraph Runtime["Composition Root (src/runtime)"]
        RT["SynapseRuntime (1141 LOC, 54 campos)"]
        PSF["ProjectExecutionScopeFactory (duplica pipeline)"]
    end

    subgraph CoreDomains["Domínios Principais (32 Módulos Acíclicos)"]
        WE["WorkEngine + Planner + ContextBridge"]
        AG["AgentGateway + AgentLoop + ProviderRouter"]
        KNOW["Research + KnowledgePipeline + Semantic + Audiovisual"]
        CU["ComputerUseGateway (CDP + PowerShell Desktop)"]
        S6["Stage 6: HandoffLedger + HandoffPackage + ObsidianBridge"]
        TM["TaskManager -> ExecutionEngine -> File/Git/Shell"]
    end

    subgraph Governance["Governança & Segurança"]
        SEC["PolicyEngine + WorkspaceGuard + Redactor + InjectionGuard"]
        APP["ApprovalCenter + ActorRegistry"]
        AUD["AuditService + CredentialVault"]
    end

    subgraph Foundation["Persistência & Kernel"]
        DB["SynapseDatabase (node:sqlite WAL+FTS5, 16 migrations)"]
        KERN["src/kernel (0 imports de saída)"]
    end

    UI --> API
    CLI --> RT
    API --> RT
    MCP --> RT
    DAEMON --> RT

    RT --> WE
    RT --> PSF
    RT --> KNOW
    RT --> CU
    RT --> S6
    PSF --> TM
    PSF --> AG
    WE --> AG
    WE --> APP
    TM --> SEC
    TM --> AUD
    S6 --> APP
    S6 --> AUD

    API -. "BYPASS Policy/Approval/Audit" .-> CU
    API -. "BYPASS ApprovalCenter" .-> WE
    MCP -. "BYPASS Policy/GitManager/FileManager" .-> SEC
    WE -. "BYPASS ProviderRouter / allowPaidProviders" .-> AG
    KNOW -. "NAO CONECTADO (knowledgeRetriever ausente)" .-> WE

    CoreDomains --> DB
    Governance --> DB
    DB --> KERN
```

### 3.4 Achados Estruturais Relevantes (Frente A)

1. **Violação de camada (`modules` → `storage`):** `src/modules/git-manager/preflight.ts:4` importa `enforceRestrictiveDirectoryPermissions` diretamente de `src/storage/database.ts`. Embora não gere ciclo entre módulos, acopla um módulo de domínio à camada de banco de dados.
2. **Duplicação completa do pipeline de execução:** `src/runtime/project-scope.ts:63-176` duplica toda a construção de `PolicyEngine`, `PowerShellAdapter`, `ShellManager`, `FileManager`, `GitManager`, `ToolRegistry`, `ExecutionEngine`, `TaskManager`, `ToolCallDispatcher` e `AgentLoop` já feita em `src/runtime/runtime.ts:380-462`, e mantém um `Map` de escopos (`scopes`) sem política de evicção/descarte.
3. **Colisão de nomes entre módulos distintos:** `src/modules/security/command-analyzer.ts` (classificação de segurança de comandos shell/PowerShell) colide conceitualmente com `src/modules/command-analyzer/` (parser de linguagem natural PT-BR/EN para propostas de `WorkPlan`).
4. **Três modelos de trabalho sem ponte:** `TaskManager` (Stage 1: chamadas atômicas de ferramentas), `WorkEngine` (Stage 2: DAG de `work_items`/`work_tasks`) e `HandoffLedgerService` (Stage 6: `agent_work_orders`/`receipts`/`verdicts`) têm papéis distintos, mas `WorkOrderRecord` não possui `workId` nem integração com `WorkEngine`, forçando multiplexação artificial no MCP (`kind: "work" | "workorder" | "all"`).
5. **Falhas de ciclo de vida e limpeza (`close()`):**
   - `SynapseRuntime.close()` (`src/runtime/runtime.ts:1136-1139`) dispara `void this.computerUseGateway.stopAllSessions(...)` (assíncrono) e imediatamente fecha `this.database.close()` (síncrono), causando race condition (`ERR_INVALID_STATE` em `gateway.ts:156`) quando há sessão de browser ativa. Também não para `daemon`, não aborta `scheduler`/`providerRouter`, não remove os 3 listeners anônimos no `EventBus` e não executa `PRAGMA wal_checkpoint`.
   - `SynapseDatabase` (`src/storage/database.ts:156-168`) não fecha `this.db` em caso de erro em `configurePragmas()`/`runMigrations()`, vazando handle.
   - `SynapseDaemon.tickOnce()` (`src/modules/autonomy/daemon.ts:168-181, 237-263`) provoca **self-deadlock de 5.000 ms** ao perder lease (`this.ticking = true` → `await this.stop()` → spin-wait por `this.ticking`), e `stop()` sobrescreve `daemon_state = STOPPED` mesmo sem deter o lease.
   - `McpStdioTransport` (`src/modules/mcp-server/stdio-transport.ts:40-47, 57-62`) fecha transporte e `runtime.close()` imediatamente no EOF de `stdin`, descartando respostas in-flight.
   - `LocalApiServer` (`src/modules/local-api/server.ts:58-80, 128-136`) polui `this.server` antes de `listen()` completar (quebrando retry após `EADDRINUSE`) e fecha sem `closeIdleConnections()`/`closeAllConnections()`.
   - `SynapseEventBus.emit()` (`src/kernel/events.ts:89-97`) não isola exceções entre listeners: falha em um bridge anônimo (`runtime.ts:559, 628, 921`) aborta os demais listeners e derruba o emissor.

---

## 4. Fluxos Efetivamente Integrados (Frente C)

```mermaid
flowchart LR
    subgraph Flow1["Fluxo 1: Solicitacao e Execucao"]
        F1_UI["Workspace UI"] --> F1_API["Local API"]
        F1_API --> F1_CA["CommandAnalyzer (Map em RAM)"]
        F1_CA --> F1_WE["WorkEngine + Planner"]
        F1_WE --> F1_AL["AgentLoop (Gemini hardcoded)"]
        F1_AL --> F1_TD["ToolDispatcher -> TaskManager -> Policy -> ExecEngine"]
        F1_AL -. "NAO PASSA POR" .-> F1_PR["ProviderRouter / allowPaidProviders"]
    end

    subgraph Flow2["Fluxo 2: Memoria e Conhecimento"]
        F2_MS["MemoryStore"] --> F2_CB["ContextBridge.buildContext()"]
        F2_KP["KnowledgePipeline (FTS5 + Semantic)"] -. "DESCONECTADO (0 callers)" .-> F2_CB
    end

    subgraph Flow3["Fluxo 3: Autonomia"]
        F3_DM["SynapseDaemon"] --> F3_SC["PersistentScheduler"]
        F3_SC --> F3_RAD["KnowledgeRadar / Briefing / WorkPlan"]
        F3_DM -. "NAO CHECADO pelo Scheduler" .-> F3_SC
        F3_SC -. "SEM AuditService / ApprovalCenter" .-> F3_AUD["Audit + ApprovalCenter"]
    end

    subgraph Flow4["Fluxo 4: Multiagentes (Stage 6)"]
        F4_MCP["MCP STDIO / CLI"] --> F4_HL["HandoffLedger + HandoffPackage + Obsidian"]
        F4_HL -. "ISOLADO (0 rotas API, 0 UI, 0 SSE, 0 Agent Runtime)" .-> F1_WE
    end
```

### 4.1 Fluxo 1 — Solicitação e Execução (`UI → Local API → Command Analyzer → Planner → Work Engine → Agent Gateway → Execution Engine → Audit → Memory → UI`)

- **O que está realmente conectado:**
  - UI (`views-work.ts`, `app-script.ts`) → `LocalApiServer` (`routes.ts:291-457, 707-727`) → `CommandAnalyzer.analyze()` / `commitProposal()` → `WorkEngine.createWork()` / `planWork()` / `runWork()` → `AgentLoopTaskExecutor` (`agent-task-executor.ts:49-161`) → `ProjectExecutionScopeFactory` (`project-scope.ts:71-175`) → `AgentLoop` → `ToolCallDispatcher` → `TaskManager` → `PolicyEngine` → `WorkspaceLock` → `ExecutionEngine` → `AuditService` → `MemoryStore` → SSE (`execution:progress`).
- **Quebras verificadas em código:**
  1. **Bypass de `ProviderRouter` e `allowPaidProviders` (`P0-6`):** `AgentLoopTaskExecutor` recebe `defaultProviderId = defaultProvider.id` (`"gemini"`, `runtime.ts:448, 496`), e `AgentLoop.run()` (`agent-loop.ts:191`) chama `this.gateway.generateInteraction()` direto, ignorando `ProviderRouter`, `ProviderManager.setDefaultProvider()` e `ResourceManager.getLimits().allowPaidProviders`.
  2. **Escopo restrito de ferramentas:** `ToolRegistry` (`runtime.ts:414-421`, `project-scope.ts:122-129`) expõe apenas `shell.exec`, `file.*` e `git.*`. Recursos das Etapas 4/5/6 (`ComputerUseGateway`, `HybridKnowledgeSearch`, `ResearchEngine`, `AudiovisualPipeline`, `HandoffLedger`) não existem como ferramentas para o `AgentLoop`.
  3. **Estratégias LLM nunca auto-selecionadas:** `CommandAnalyzer` (`analyzer.ts:371`) e `Planner` (`planner.ts:35`) sempre caem na estratégia determinística offline; botões `Plan`/`Run` da UI (`views-work.ts:318-323, 638-644`) enviam `{}` sem `strategyId`/`providerId`/`model`.
  4. **Análises voláteis em memória:** `CommandAnalyzer.recentAnalyses` (`analyzer.ts:362`) vive em `Map` em RAM e se perde ao reiniciar o servidor.
  5. **Ausência de etapa automatizada de verificação pós-execução:** `WorkEngine` marca a tarefa como `COMPLETED` assim que o `AgentLoop` retorna texto (`agent-task-executor.ts:99`), sem executar checks/testes do projeto.

### 4.2 Fluxo 2 — Memória e Conhecimento (`Research → Knowledge Pipeline → FTS5 / Semantic Search → Context Bridge → Agent / Work`)

- **O que está realmente conectado:**
  - `MemoryStore` (`memory-store/store.ts`) alimenta `ContextBridge.buildContext()` (`context-bridge/bridge.ts:145-515`) com isolamento por projeto.
  - `ResearchEngine` e `AudiovisualPipeline` alimentam `KnowledgePipeline` (SQLite FTS5) e `SqliteSemanticSearchAdapter` (`runtime.ts:702`), consultáveis por `HybridKnowledgeSearch` via `/api/knowledge`, `/api/semantic/search` e `AutonomousKnowledgeRadar`.
- **Quebra crítica verificada (`P1-1`):**
  - `ContextBridge` define `knowledgeRetriever` e `buildContextWithKnowledge()` (`src/modules/context-bridge/bridge.ts:46-50, 99-143`), **mas `src/runtime/runtime.ts:471-475` instancia `new ContextBridge({ projectRegistry, workRepository, memoryStore })` SEM `knowledgeRetriever`** (pois `hybridSearch` só é criado nas linhas `684-704`).
  - `buildContextWithKnowledge()` tem **0 chamadores em todo `src/`**. `WorkEngine` (`engine.ts:208, 691`), `CommandAnalyzer` (`analyzer.ts:247, 277`) e `LocalApiServer` (`routes.ts:336`) chamam apenas `buildContext()` síncrono. **Todo o conhecimento adquirido pelas Etapas 4 e 5 nunca chega ao modelo durante planejamento ou execução de trabalhos.**

### 4.3 Fluxo 3 — Autonomia (`Daemon → Scheduler → Autonomy Governance → Work / Knowledge Radar → Briefing / Notifications → Audit`)

- **O que está realmente conectado:**
  - `SynapseDaemon` adquire lease (`ProcessLeaseManager`), recupera trabalhos `RUNNING` via `workEngine.resumeWork()` (`runtime.ts:879-890`) e dispara `PersistentScheduler.tick()` periodicamente.
  - O dispatcher (`runtime.ts:783-855`) executa `KNOWLEDGE_RADAR`, `DAILY_BRIEFING`, `LEARNING_REVIEW` e `WORK_PLAN` respeitando slots de concorrência (`ResourceManager.acquireJobSlot()`).
- **Quebras verificadas (`P1-9`):**
  1. **Zero integração com `AuditService`:** `SynapseDaemon`, `PersistentScheduler` e `AutonomousKnowledgeRadar` não recebem `AuditService`. Jobs autônomos sem chamadas de tool geram `0` registros na trilha de auditoria.
  2. **Modo do Daemon desconectado do Scheduler:** `daemon.setAutonomyMode()` (`daemon.ts:232-235`) grava em `daemon_state`, mas `scheduler.executeSchedule()` (`scheduler.ts:504-508`) lê apenas `schedule.autonomyMode`. Colocar o daemon em `OBSERVE` não restringe schedules em `EXECUTE`.
  3. **`WORK_PLAN` muta estado em modo `OBSERVE`:** `scheduler.ts:495-502` classifica `WORK_PLAN` em `OBSERVE`/`PREPARE` como `"OBSERVE_RESEARCH"`, permitindo que `runtime.ts:827-854` crie e planeje `WorkItem` em SQLite/MemoryStore mesmo sob `OBSERVE`.
  4. **Runs `WAITING_APPROVAL` sem saída:** schedules barrados por `REQUIRE_APPROVAL`/`ALWAYS_APPROVE` (`scheduler.ts:473-527`) nunca criam solicitação no `ApprovalCenter`, não notificam o `NotificationCenter` e não possuem ação de aprovação/retomada na API ou UI.
  5. **Orçamento de tokens/custo inativo:** `ResourceManager.recordUsage()` nunca recebe `tokensUsed` nem `estimatedCostUsd` em nenhum lugar de `src/` — `tokensUsedToday` permanece `0` e o auto-pause por `maxDailyTokens` (`resource-manager.ts:189`) nunca dispara.

### 4.4 Fluxo 4 — Multiagentes (`Handoff Ledger → WorkOrder → RunReceipt → ReviewVerdict → Handoff Package → MCP / Obsidian`)

- **O que está realmente conectado:**
  - `ActorRegistry` (4 principais padrão), `HandoffLedgerService` (máquina de estados completa, anti-autoaprovação, circuit breaker de 3 ciclos, gate `HUMAN` em `HIGH`/`CRITICAL`, auditoria), `HandoffPackageService` (SHA-256 + Ed25519 v2.0.0), `ObsidianBridgeService` e `SynapseMcpServer` (17 tools) operam de forma coesa via MCP STDIO, CLI parcial (`workorder list`/`inspect`, `handoff`, `obsidian`) e API TypeScript.
- **Quebras verificadas (`P1-10`):**
  - **Silo completo frente ao restante do workspace:** `handoffLedger`, `handoffPackage` e `obsidianBridge` possuem **0 rotas na `LocalApiServer`**, **0 telas na Workspace UI**, **0 encaminhamentos SSE** (apesar dos eventos estarem definidos em `src/kernel/events.ts:61-64`), **0 integração com `WorkEngine`, `SynapseDaemon` ou `DailyBriefingService`**, e **nenhum Agent Runtime** que consuma/execute `WorkOrder`s autonomamente.

### 4.5 Fluxo 5 — Segurança (`Identity → Policy → Approval → Execution → Redaction → Audit`)

- **Diagnóstico verificado:** **NÃO existe um pipeline único e uniforme `Identity → Policy → Approval → Audit`.** O código apresenta **5 caminhos paralelos e desconectados**:

| Superfície | Identidade (`ActorRegistry`) | Política (`PolicyEngine`) | Aprovação (`ApprovalCenter`) | Auditoria (`AuditService`) |
| --- | --- | --- | --- | --- |
| **1. `TaskManager` → `ExecutionEngine`** | **NÃO** (string livre `actor`) | **SIM** (completo + `.synapse/policy.jsonc` + TOCTOU + token single-use) | **NÃO** (usa `IApprovalHandler`, não `ApprovalCenter`) | **SIM** |
| **2. `WorkEngine`** | **NÃO** (string livre `actor`) | **PARCIAL** (apenas dentro de chamadas de tool, não no plano/work) | **PARCIAL / CONTORNÁVEL** (EventBus → `ApprovalCenter`, mas `workEngine.approveTask()` pula tudo e `revalidateAndConsume()` não é chamado) | **NÃO** (apenas `work_events`; só tools internas auditam) |
| **3. `LocalApiServer`** | **NÃO** (token único flat + `body.decidedBy`/`body.actor` confiáveis) | **NÃO** | **QUEBRADO / CONTORNÁVEL** (UI envia `"human-operator"` → 403 em HIGH/CRITICAL; rota `/tasks/:id/approve` pula `ApprovalCenter`) | **NÃO** |
| **4. `SynapseMcpServer`** | **SIM** (principal não-HUMAN verificado a cada request) | **NÃO** (ignora `.synapse/policy.jsonc`, `GitManager` e `FileManager`) | **N/A** (tools destrutivas omitidas do catálogo) | **SIM** (apenas `tools/call`, `policyLevel: "AUTO"` fixo; omite `resources/read`) |
| **5. `ComputerUseGateway`** | **NÃO** | **NÃO** (usa `DomainPolicyConfig` próprio) | **CONTORNÁVEL** (confia em `body.approvedByHuman`; pula `ApprovalCenter` sem `workId`) | **NÃO** (grava só em `computer_use_actions`) |

---

## 5. Matriz de Segurança (15 Componentes Auditados — Frente B)

| # | Componente | Controle Existente | Evidência (Código Verificado) | Risco Residual |
| --- | --- | --- | --- | --- |
| 1 | **LocalApiServer** (`src/modules/local-api/`) | Bind `127.0.0.1`, checagem Host/Origin, `timingSafeEqual` no token, cookie `HttpOnly; SameSite=Strict` + `X-Synapse-CSRF`, cap 256 KB, Zod nos payloads, erros/SSE redatados. | `server.ts:71,88-95,113`; `security.ts:18-199`; `routes.ts:419-457,549-561,691-704`; `routes-stage5.ts:262-413`. | **CRÍTICO (P0):** `GET /` entrega session cookie + CSRF sem autenticação (`P0-1`); zero RBAC/escopos; confia em `body.decidedBy`/`body.actor`/`body.approvedByHuman` (`P0-2`, `P0-4`); 66+ rotas mutantes pulam `PolicyEngine`/`ApprovalCenter`/`AuditService` (`P0-7`). |
| 2 | **ApprovalCenter** (`src/modules/work-engine/approval-center.ts`) | Persistência SQLite, anti-autoaprovação (serviço + repo), TTL, SHA-256 content digest, gate `HUMAN` + `approve:high_risk` em `HIGH`/`CRITICAL`, método `revalidateAndConsume()`. | `approval-center.ts:184-219,268-389,399-488`; `work-engine/engine.ts:296-343,508-513`. | **CRÍTICO (P0):** `revalidateAndConsume()` tem `0` chamadores em `src/` (`P0-3`); `WorkEngine.approveTask()` contorna `ApprovalCenter` (`P0-2`); strings não registradas aprovam `MEDIUM` ou negam qualquer aprovação (`P1-5`); escrita em duas tabelas fora de transação e `catch {}` engolindo erro no hook (`P1-13`). |
| 3 | **ActorRegistry** (`src/modules/handoff-ledger/actor-registry.ts`) | Store SQLite server-side, bloqueia `approve:high_risk` para não-HUMAN, bloqueia registro de HUMAN sem operador pós-bootstrap, checa expiração/revogação/spoofing de kind. | `actor-registry.ts:169-290,315-400`. | **ALTO (P1):** Omitir `registeredByActorId` permite registrar principal não-HUMAN até com `admin:actors`; `revokePrincipal()` não valida autoridade do chamador (`P1-5`); não é vinculado à `LocalApiServer` nem ao `PolicyEngine`. |
| 4 | **HandoffLedgerService** (`src/modules/handoff-ledger/ledger-service.ts`) | Checagem de escopo/capacidade via `ActorRegistry`, FSM estrita, anti-auto-revisão, gate `HUMAN` em `HIGH`/`CRITICAL`, circuit breaker de 3 ciclos, gate de fechamento, `AuditService`. | `ledger-service.ts:22-32,125-166,191,412-484,558-642`. | **ALTO (P1):** Confia no `riskLevel` declarado pelo agente em `createWorkOrder()` (permite downgrade de `HIGH` → `LOW` para pular aprovação humana); `closeWorkOrder()` não exige que `approvedVerdict.receiptId` corresponda ao último receipt aprovado (`P1-6`). |
| 5 | **SynapseMcpServer & StdioTransport** (`src/modules/mcp-server/`) | Principal não-HUMAN vinculado no servidor e revalidado a cada chamada, bloqueio de `actorId`/`scopes` do cliente, 17 tools allowlisted + Zod, `WorkspaceGuard`, rate/flood limit, `AbortSignal`, redação e audit em `tools/call`. | `server.ts:128,138-154,350-440,495-669,813-878,949-962`; `stdio-transport.ts:35-47,69-76`. | **CRÍTICO (P0):** Reimplementa Git/File sem `GitManager`/`FileManager` (RCE via `.git/config`, sem check de hardlink, OOM em `readFileSync`) e ignora `PolicyEngine`/`.synapse/policy.jsonc` (`P0-8`); `synapse.verify.run` executa scripts `npm run` como `AUTO` (`P1-4`); EOF derruba respostas in-flight (`P1-11`); `readline` sem limite pré-buffer e `resources/read` sem audit/rate-limit (`P2-5`). |
| 6 | **ComputerUseGateway** (`src/modules/computer-use/`) | Validação `http`/`https`, allowlist/blocklist de domínios, check pós-redirect, limites de passo/tempo, perfil temporário, bloqueio de downloads, scan de prompt injection em navigate/extract. | `gateway.ts:126,183-188,218-229,311,403-491,604,710-784`; `browser-agent.ts:119`; `desktop-adapter.ts:23-57`; `computer-use-repository.ts:24-37`. | **CRÍTICO (P0):** Confia em `approvedByHuman` do HTTP; `openSession()` sobrescreve `allowedDomains` globais; `127.0.0.1`/`localhost` permitidos por padrão (cadeia com `P0-1`); `approvedByHuman` ignora domínio bloqueado pós-redirect (`P0-4`); captura de desktop `AUTO` sem aprovação/redação, `spawn("powershell.exe")` direto vazando `process.env`, Chromium `--no-sandbox` (`P1-8`); sem `PolicyEngine`/`AuditService`. |
| 7 | **HandoffPackage & SigningKeys** (`src/modules/handoff-package/`) | Schema v2.0.0 com assinatura Ed25519 sobre JSON canônico + SHA-256 por arquivo, chaves privadas apenas no `CredentialVault`, rotação/revogação, rejeição de symlink/arquivos extras, anti-replay, bloqueio de `HIGH` injection, redação e audit. | `service.ts:219-233,366-390,458-592,634-740`; `signing-keys.ts:73-138,195-274`; `runtime.ts:893-899`. | **CRÍTICO (P0):** `.synapse/handoff-trust-store.json` sem assinatura/HMAC e gravável via `file.edit` (`AUTO`) (`P0-5`); aceita v1.0.0 sem assinatura por padrão (`P1-2`); `operatorActorId` opcional, re-registro des-revoga chave e chave privada revogada permanece no Vault (`P1-3`); `verifyPackage()` lê arquivo inteiro antes do cap de 5 MB (`P2-7`). |
| 8 | **ObsidianBridgeService** (`src/modules/obsidian-bridge/bridge.ts`) | Checagem `ActorRegistry`, `isPathWithinWorkspace`, frontmatter `managed_by: synapse` + `content_sha256`, escrita atômica tmp+rename, `allowReverseImport` opt-in, filtro de tag, bloqueio de `HIGH` injection, redação e audit. | `bridge.ts:160-200,274-286,335-398,442-536`. | **MÉDIO (P2):** Sem checagem de symlink/reparse point em subdiretórios do vault ou em `docs/adr/`; `importTag: ""` captura todas as notas; caminhada recursiva sem limite; contorna `PolicyEngine` (`P2-4`). |
| 9 | **ExecutionEngine & NodeProcessRunner** (`src/modules/execution-engine/`) | `AuthorizedOperation` com símbolo branded + SHA-256 `inputDigest` + anti-replay `WeakSet`, Zod, redação completa; `shell: false`, `sanitizeEnvironment()`, bloqueio de null-byte, stdout/stderr limitados, timeout + tree kill. | `engine.ts:35-106`; `process-runner.ts:40-271`. | **MÉDIO (P2):** Forte quando utilizado, mas contornado por chamadores diretos de `child_process` (`desktop-adapter.ts:30`, `browser-agent.ts:114`, `startup-manager.ts:34,48`) e por chamadores diretos do runner fora do `PolicyEngine` (`mcp-server/server.ts`). |
| 10 | **PolicyEngine & OperationPolicyRegistry** (`src/modules/security/policy-*.ts`, `command-analyzer.ts`) | Snapshots congelados (`deepFreeze`), default-deny, overlay monotônico `.synapse/policy.jsonc`, `revalidateAuthorized()` anti-TOCTOU, desofuscação de backticks e regras hard-deny. | `policy-engine.ts:115-257`; `policy-registry.ts:270-311,611-625`; `command-analyzer.ts:11-219`. | **ALTO (P1):** Aplicado apenas ao pipeline `TaskManager → ExecutionEngine`; `git.merge` classificado como `CONDITIONAL` em vez de `HUMAN_APPROVAL` (conflita com `AGENTS.md` §6.1 e `ApprovalCenter`, `P1-7`); `IApprovalHandler` não valida identidade no `ActorRegistry`; `file.edit` é `AUTO` sobre `handoff-trust-store.json`. |
| 11 | **WorkspaceGuard** (`src/modules/security/workspace-guard.ts`) | `realpathSync` canônico (incluindo ancestral inexistente), bloqueio de null-byte/UNC/device-path, normalização cross-OS, `hasReparsePointInPathChain()`, `isHardlinkedFile()`, detecção de `.env`/`.git`/`.synapse/(config\|policy)`. | `workspace-guard.ts:6-26,61-315`. | **CRÍTICO/ALTO (P0/P2):** Omite `.synapse/handoff-trust-store.json` (`P0-5`); NTFS Alternate Data Streams (`.env::$DATA`) contornam `SENSITIVE_BASENAME_PATTERNS`; `hasReparsePointInPathChain()` para em `!existsSync` e não detecta symlinks quebrados (`P2-3`). |
| 12 | **CredentialVault** (`src/modules/security/credential-vault.ts`) | Windows Credential Manager nativo (Win32 DPAPI via `advapi32.dll`), segredos apenas via STDIN (nunca CLI/env/SQLite), backend fail-closed em OS não suportado, SQLite só com metadados, erros redatados. | `credential-vault.ts:23-263,282-393`; `routes.ts:691-704`. | **ALTO (P1):** Nenhuma autorização interna (`PolicyEngine`/`ApprovalCenter`/`ActorRegistry`) e zero eventos no `AuditService` em `setCredential`/`resolveSecret`/`deleteCredential`; exposto via `LocalApiServer` flat-auth (`P0-7`). |
| 13 | **Redactor** (`src/modules/security/redactor.ts`) | `redactValue()` recursivo (anti-ciclo + chaves sensíveis) e `redactText()` cobrindo PEM, Bearer, JWT, `sk-ant-`, `sk-`, `ghp_`, `github_pat_`, `AIza`, `AKIA`, credenciais em URL e `key=value`. | `redactor.ts:1-76`. | **MÉDIO (P2):** Regex da linha 25 falha em pares chave-valor JSON com aspas (`{"password": "secret"}`); omite prefixos `gho_`/`ghu_`/`ghs_`/`ghr_`, `ASIA*`, `xox*`, `npm_*`, `ya29.*`, `sk_live_*` e `Basic <b64>`; não aplicado a saídas de desktop/inspect do `ComputerUseGateway` (`P2-1`). |
| 14 | **PromptInjectionGuard** (`src/modules/security/prompt-injection-guard.ts`) | Scanner compartilhado (`NONE`/`LOW`/`MEDIUM`/`HIGH`) com excerto redatado; bloqueia `HIGH` em importações de `HandoffPackage` e `ObsidianBridge`. | `prompt-injection-guard.ts:4-82`; `service.ts:699`; `bridge.ts:483`; `gateway.ts:348,451`; `server.ts:545,644`. | **MÉDIO (P2):** Recorta texto em `40.000` chars (`line 49`), facilmente contornado por padding em notas Obsidian (256 KB), MCP (128 KB) e pacotes Handoff (5 MB); apenas 6 regexes em inglês; nível `MEDIUM` (`<system>`, `run powershell`) não bloqueia; ausente em `mcp` `file.search`/`git.log`/`resources/read` e browser `inspect()` (`P2-2`). |
| 15 | **AuditService & AuditRepository** (`src/modules/audit/audit-service.ts`, `src/storage/repositories/audit-repository.ts`) | Redata `input`, `workingDirectory` e `errorSummary` antes do `INSERT` SQLite + log Pino + `EventBus`; repositório expõe somente `append()` e `query()`. | `audit-service.ts:52-105`; `audit-repository.ts:67-149`; `001-initial.ts:27-49`. | **MÉDIO (P2):** Sem triggers SQLite `BEFORE UPDATE`/`BEFORE DELETE` nem hash chain de integridade (`P2-6`); superfícies críticas (`LocalApiServer`, `CredentialVault`, `ComputerUseGateway`, `SynapseDaemon`, `WindowsStartupManager`, MCP `resources/read`) não gravam eventos no `AuditService`. |

---

## 6. Problemas Arquiteturais e de Segurança (Priorizados)

### Bloqueadores P0 — Obrigatórios Antes do Merge na `main`

| ID | Arquivo / Componente | Problema & Evidência | Impacto | Recomendação | Merge Gate |
| --- | --- | --- | --- | --- | --- |
| **P0-1** | `src/modules/local-api/server.ts:94-117`<br>`src/modules/workspace-ui/index.ts:20,100-108` | `GET /` (sem autenticação prévia) define `Set-Cookie: synapse_session=<sessionToken>` e embute `csrfToken` no HTML (`<meta name="synapse-csrf">`). | Qualquer processo/agente/browser local com acesso a `127.0.0.1:4789` obtém credenciais plenas de admin para todas as 66+ rotas. | Exigir bootstrap explícito de sessão via token one-time impresso no CLI/TTY (`synapse ui --token` / `/auth/exchange`) armazenado apenas em cookie `HttpOnly` após troca única, nunca re-expondo o token em `GET /` subsequentes. | **OBRIGATÓRIO** |
| **P0-2** | `src/modules/local-api/routes.ts:419-457,549-561`<br>`src/modules/workspace-ui/views-ops.ts:488`<br>`src/modules/work-engine/engine.ts:296-343` | (a) `POST /api/approvals/:id/decide` confia em `body.decidedBy` (forja `"human-owner"`); (b) UI envia `"human-operator"` (não registrado → `403` em `HIGH`/`CRITICAL`, quebrando aprovação humana real); (c) `POST /api/works/:w/tasks/:t/approve` chama `workEngine.approveTask()` direto, pulando todo o `ApprovalCenter`. | Forja de aprovação humana, bypass total do `ApprovalCenter` e quebra funcional da UI para aprovações `HIGH`/`CRITICAL`. | Vincular a sessão HTTP autenticada a um `ActorPrincipal` verificado no servidor (nunca aceitar `body.decidedBy`/`body.actor`), corrigir UI para usar o ator da sessão autenticada e redirecionar `/tasks/:t/approve\|deny` obrigatoriamente pelo `ApprovalCenter.decide()`. | **OBRIGATÓRIO** |
| **P0-3** | `src/modules/work-engine/approval-center.ts:399-488`<br>`src/modules/work-engine/engine.ts:508-513` | `ApprovalCenter.revalidateAndConsume()` possui **0 chamadores em produção** (`src/`). `WorkEngine.runWork()` verifica eventos `APPROVAL_GRANTED` em vez de revalidar digest, expiração e consumo único. | Aprovações expiradas, adulteradas ou reutilizadas não são bloqueadas no momento da execução. | Invocar `approvalCenter.revalidateAndConsume()` em `WorkEngine.runWork()` imediatamente antes de executar cada tarefa que requereu aprovação, com verificação do digest do payload real da tarefa. | **OBRIGATÓRIO** |
| **P0-4** | `src/modules/local-api/routes-stage5.ts:103-134,320-382`<br>`src/modules/computer-use/gateway.ts:126,218-229,311,604`<br>`src/storage/repositories/computer-use-repository.ts:24-37` | Rotas aceitam booleano `body.approvedByHuman` do cliente; `openSession()` sobrescreve `allowedDomains` globais; `DEFAULT_DOMAIN_POLICY` inclui `127.0.0.1` e `localhost`; `approvedByHuman` pula bloqueio pós-redirect até para domínios na blocklist; `requireApprovalBlock()` ignora `ApprovalCenter` quando `workId` é nulo. | Bypass total de aprovação no Computer Use + cadeia SSRF/browser local direto contra `LocalApiServer` (`P0-1`). | Remover `127.0.0.1`/`localhost` da allowlist padrão; impedir `openSession()` de ampliar política global (interseção obrigatória); remover `body.approvedByHuman` e exigir `approvalId` consumido via `ApprovalCenter.revalidateAndConsume()`; nunca pular blocklist/protocolo inseguro após redirect. | **OBRIGATÓRIO** |
| **P0-5** | `src/modules/handoff-package/signing-keys.ts:77-120`<br>`src/runtime/runtime.ts:893-899`<br>`src/modules/security/workspace-guard.ts:6-23`<br>`src/modules/security/policy-registry.ts:274-281` | `.synapse/handoff-trust-store.json` é JSON em texto plano sem HMAC e está ausente de `SENSITIVE_CONFIG_PATTERNS` no `WorkspaceGuard`; `file.edit`/`file.create` são `AUTO`. | Qualquer agente com política `AUTO` de arquivo pode injetar chaves públicas Ed25519 maliciosas, des-revogar chaves comprometidas ou apagar o replay ledger. | Incluir `.synapse/handoff-trust-store.json` (e todo `.synapse/*.json*`) nas regras sensíveis/bloqueadas do `WorkspaceGuard` + `PolicyEngine` (`DENIED` para agentes), e proteger sua integridade via SQLite/HMAC com segredo no `CredentialVault`. | **OBRIGATÓRIO** |
| **P0-6** | `src/runtime/runtime.ts:448,491-497`<br>`src/modules/agent-gateway/gateway.ts:44,82-151`<br>`src/modules/agent-gateway/agent-loop.ts:191`<br>`src/modules/work-engine/agent-task-executor.ts:68` | `AgentLoopTaskExecutor` fixa `defaultProviderId = "gemini"`; `AgentGateway.generateInteraction()` não verifica `allowPaidProviders: false`; `ProviderManager.setDefaultProvider("ollama-local")` não atualiza `AgentGateway.defaultProviderId` (`readonly`). | Violação direta da postura de segurança padrão (`allowPaidProviders: false`): `WorkEngine` e `runAgentPrompt()` acionam API paga Gemini se `GEMINI_API_KEY` existir no ambiente. | Enforçar o guard `allowPaidProviders` centralmente dentro de `AgentGateway.generateInteraction()` para qualquer provedor com `locality === "cloud"` / `costClass !== "free"`, e sincronizar o provedor padrão mutável entre `ProviderManager`, `ProviderRouter` e `AgentGateway`. | **OBRIGATÓRIO** |
| **P0-7** | `src/modules/local-api/routes.ts:691-704`<br>`src/modules/local-api/routes-stage4.ts:115-120`<br>`src/modules/local-api/routes-stage5.ts:262-267,313-318,402-413`<br>`src/modules/audiovisual/pipeline.ts:246-266` | Rotas mutantes críticas da `LocalApiServer` (gravar/excluir chaves no `CredentialVault`, alterar política de `ComputerUse`, instalar/desinstalar Windows Startup, modo `EXECUTE` do daemon, `POST /api/media/process-file` com leitura de path arbitrário fora do workspace) executam sem `PolicyEngine`, `ApprovalCenter` ou `AuditService`. | Escalada de privilégio local, sobrescrita de chaves privadas Ed25519, persistência no OS e leitura arbitrária de arquivos fora do workspace sem auditoria. | Validar `POST /api/media/process-file` com `WorkspaceGuard`; bloquear escrita/exclusão de chaves reservadas (`handoff.ed25519.*`) via API genérica do vault; exigir `AuditService` e gate `PolicyEngine`/`ApprovalCenter` (ator `HUMAN`) para mutações `HIGH`/`CRITICAL` na API. | **OBRIGATÓRIO** |
| **P0-8** | `src/modules/mcp-server/server.ts:495-669,949-962`<br>Comparar com `src/modules/git-manager/preflight.ts:67-160` e `src/modules/file-manager/manager.ts:233-283` | `SynapseMcpServer` executa `git status`/`diff`/`log` e `fs.readFileSync` diretamente, sem `GitManager` (`buildSafeGitGlobalArgs`, `inspectGitRepository`, `--no-ext-diff --no-textconv`), sem `FileManager` (checagem `nlink > 1`, leitura limitada por `fd`, detecção de binário) e sem `PolicyEngine` (`.synapse/policy.jsonc` ignorado). | RCE via `.git/config` malicioso (`core.fsmonitor`, `diff.external`, `textconv`, `filter.*`), bypass de hardlink e `deniedPaths`, e OOM/DoS em arquivos grandes via MCP. | Delegar operações `synapse.git.*` e `synapse.file.*` às primitivas endurecidas de `GitManager` e `FileManager` e submeter todas as tools MCP ao `PolicyEngine` (respeitando `.synapse/policy.jsonc`). | **OBRIGATÓRIO** |

### Alta Prioridade P1 — Fortemente Recomendados Antes do Merge

| ID | Arquivo / Componente | Problema & Evidência | Impacto | Recomendação | Merge Gate |
| --- | --- | --- | --- | --- | --- |
| **P1-1** | `src/runtime/runtime.ts:471-475`<br>`src/modules/context-bridge/bridge.ts:46-50,99-143` | `ContextBridge` é instanciado sem `knowledgeRetriever`; `buildContextWithKnowledge()` tem `0` chamadores em `src/`. | Base de conhecimento (FTS5 + Busca Semântica Híbrida das Etapas 4/5) nunca chega ao planejamento/execução do `WorkEngine`. | Injetar `hybridSearch` (ou resolver lazy) no `ContextBridge` e usar `buildContextWithKnowledge()` em `WorkEngine.planWork()`/`runWork()` e `CommandAnalyzer`. | **RECOMENDADO** |
| **P1-2** | `src/modules/handoff-package/service.ts:634-649` | `importPackage()` assume `requireSignature: false` e `allowUnsignedLegacy: true` por padrão. | Ataque de downgrade: atacante remove assinatura Ed25519 v2.0.0, seta `schemaVersion: "1.0.0"`, recalcula SHA-256 e importa pacote forjado. | Alterar padrão para `requireSignature: true` e `allowUnsignedLegacy: false`, exigindo opt-in explícito para v1.0.0. | **RECOMENDADO** |
| **P1-3** | `src/modules/handoff-package/signing-keys.ts:122-138,195-217,237-274` | `operatorActorId` opcional pula autorização de gerenciamento de chaves; `registerTrustedPublicKey()` des-revoga silenciosamente `keyId` revogado; `revokeKey()`/`rotateKey()` não removem a chave privada do `CredentialVault`. | Reativação silenciosa de chave comprometida e permanência de material privado revogado no cofre. | Tornar `operatorActorId` obrigatório (`HUMAN`), rejeitar re-registro de chave `REVOKED` e excluir chave privada do `CredentialVault` na revogação/rotação. | **RECOMENDADO** |
| **P1-4** | `src/modules/mcp-server/server.ts:813-841,956-957`<br>`src/modules/mcp-server/schemas.ts:446-462` | `synapse.verify.run` executa `npm run <check>` (scripts arbitrários de `package.json` + hooks `pre*`/`post*`) rotulado como `mutating: false` e auditado como `AUTO`, sem `PolicyEngine`. | Execução de código arbitrário via `package.json` modificado sob cobertura de verificação read-only. | Submeter `synapse.verify.run` ao `PolicyEngine` (com `--ignore-scripts` ou validação de script) e auditar nível de política real. | **RECOMENDADO** |
| **P1-5** | `src/modules/work-engine/approval-center.ts:286-353`<br>`src/modules/handoff-ledger/actor-registry.ts:229-317` | Strings não registradas podem aprovar solicitações `MEDIUM` ou negar qualquer aprovação; `ActorRegistry.registerPrincipal()` permite registro não autenticado de não-HUMAN com `admin:actors`; `revokePrincipal()` não exige chamador autorizado. | Escalada de escopo administrativo no `ActorRegistry` e negação/aprovação por identidades arbitrárias. | Exigir principal registrado/ativo para qualquer decisão no `ApprovalCenter` e exigir operador `HUMAN` (`admin:actors`) para qualquer `registerPrincipal()`/`revokePrincipal()` pós-bootstrap. | **RECOMENDADO** |
| **P1-6** | `src/modules/handoff-ledger/ledger-service.ts:191,577-603` | `createWorkOrder()` confia no `riskLevel` informado pelo agente (sem classificação de política); `closeWorkOrder()` não verifica se `approvedVerdict.receiptId` aponta para o receipt mais recente aprovado nem se houve falha posterior. | Agente pode rebaixar `WorkOrder` de risco `HIGH` para `LOW` e fechar ordem com veredito obsoleto. | Classificar risco mínimo no servidor a partir do escopo/operações e exigir vínculo estrito `approvedVerdict.receiptId === latestPassingReceipt.receiptId` sem falhas posteriores. | **RECOMENDADO** |
| **P1-7** | `src/modules/security/policy-registry.ts:611-625`<br>`src/modules/security/command-analyzer.ts:99-103`<br>`src/modules/security/policy-engine.ts:250` | `git.merge` está como `CONDITIONAL` em vez de `HUMAN_APPROVAL` (violando `AGENTS.md` §6.1 e conflitando com `ApprovalCenter`); `PolicyEngine` aceita `approvedBy` não verificado do `IApprovalHandler`. | Inconsistência de política em `git merge` e identidade de aprovação não verificada. | Elevar `git.merge` para `HUMAN_APPROVAL` em `policy-registry.ts` e `command-analyzer.ts` e validar aprovadores via `ActorRegistry`. | **RECOMENDADO** |
| **P1-8** | `src/modules/computer-use/gateway.ts:403-442,710-784`<br>`src/modules/computer-use/desktop-adapter.ts:23-57`<br>`src/modules/computer-use/browser-agent.ts:119` | `captureDesktopScreenshot`/`inspectDesktopWindows` rodam como `AUTO` sem aprovação/redação/audit; `WindowsDesktopAdapter` usa `child_process.spawn("powershell.exe")` vazando `process.env`; Chromium roda com `--no-sandbox`; `inspect()` retorna valores DOM sem redação/scan. | Exfiltração de tela/janelas/variáveis de ambiente e redução do isolamento do navegador. | Rotear desktop adapter pelo `NodeProcessRunner` (`sanitizeEnvironment`), exigir aprovação/audit para captura de desktop, redatar títulos/DOM e remover `--no-sandbox` (opt-in apenas em CI Linux se necessário). | **RECOMENDADO** |
| **P1-9** | `src/modules/autonomy/daemon.ts:232-235`<br>`src/modules/autonomy/scheduler.ts:473-527`<br>`src/modules/autonomy/resource-manager.ts:189` | `ResourceManager.recordUsage()` nunca recebe tokens/custo (`tokensUsedToday` sempre `0`); `daemon.setAutonomyMode()` é ignorado pelo scheduler; `SynapseDaemon`/`PersistentScheduler` não gravam no `AuditService`; runs `WAITING_APPROVAL` não entram no `ApprovalCenter`. | Circuit breaker de custo/tokens inoperante, modo `OBSERVE` do daemon ineficaz e autonomia sem trilha de auditoria. | Conectar telemetria de `AgentLoop`/`ProviderRouter` ao `ResourceManager`, propagar modo efetivo do daemon ao scheduler, auditar execuções autônomas e integrar `WAITING_APPROVAL` ao `ApprovalCenter`. | **RECOMENDADO** |
| **P1-10** | `src/runtime/runtime.ts:1136-1139`<br>`src/modules/computer-use/gateway.ts:140-167,183-188`<br>`src/storage/database.ts:156-168,275-280` | `runtime.close()` fecha SQLite síncrono enquanto `stopAllSessions()` ainda grava no DB (race + rejeição não tratada); não para `daemon`/controllers/listeners; `SynapseDatabase` vaza handle se init falhar; `getActiveSessionOrThrow()` sobrescreve status `EXPIRED` para `STOPPED`. | Crashes no shutdown, leases de daemon órfãos e corrupção de estado de sessão. | Introduzir `async close()`/`dispose()` ordenado (parar daemon → sessões browser → controllers → listeners → `PRAGMA wal_checkpoint` → `db.close()`), fechar DB em falha no construtor e corrigir race `EXPIRED`/`STOPPED`. | **RECOMENDADO** |
| **P1-11** | `src/modules/autonomy/daemon.ts:168-181,237-263`<br>`src/modules/mcp-server/stdio-transport.ts:40-47,57-62`<br>`src/modules/local-api/server.ts:58-80,128-136` | Self-deadlock de 5s em `SynapseDaemon.tickOnce()` na perda de lease + overwrite de `STOPPED` sem deter lease; `McpStdioTransport` descarta respostas in-flight no EOF de `stdin`; `LocalApiServer` polui `this.server` em erro de `listen()` e trava em sockets keep-alive no `close()`. | Travamentos de shutdown/daemon, perda de respostas MCP em clientes batch e falha de retry de porta. | Corrigir reentrância de `stop()` no daemon (checar lease antes de gravar `STOPPED`), rastrear `Set<Promise>` no `McpStdioTransport` até drenar no EOF e atribuir `this.server` só pós-`listen` + `closeIdleConnections()`. | **RECOMENDADO** |
| **P1-12** | `src/modules/agent-gateway/gateway.ts:42-77`<br>`src/modules/agent-gateway/provider-manager.ts:195-244`<br>`src/modules/agent-gateway/provider-router.ts:585-620` | `AgentGateway` não suporta `unregisterProvider()` nem `setDefaultProvider()` (provedores removidos/desabilitados continuam chamáveis em RAM); `ProviderRouter.invokeText()` chama adaptadores diretamente pulando timeout/retry do gateway. | Dessincronização de provedores em runtime e perda das garantias de timeout/backoff no roteamento. | Adicionar `unregisterProvider()`/`setDefaultProvider()` no `AgentGateway`, sincronizar a partir do `ProviderManager` e abstrair streaming opcional na interface `IAgentProvider`. | **RECOMENDADO** |
| **P1-13** | `src/modules/work-engine/approval-center.ts:184-219,356-389`<br>`src/kernel/events.ts:89-97` | Escritas em `work_approvals` + `approval_governance` ocorrem fora de transação SQLite; linha 386 engole qualquer erro no hook de retomada; `SynapseEventBus.emit()` não isola falhas entre listeners. | Split-brain entre tabela de aprovação e governança, tarefas presas em `WAITING_APPROVAL` e cascata de falha em eventos. | Envolver escritas duplas do `ApprovalCenter` em transação única, filtrar apenas transição inválida esperada no catch do hook e envolver listeners do `EventBus` em isolamento de erro com logging. | **RECOMENDADO** |
| **P1-14** | `src/modules/local-api/routes.ts`, `src/modules/local-api/sse.ts:19-43`, `src/modules/workspace-ui/` | Stage 6 (`HandoffLedger`, `HandoffPackage`, `ObsidianBridge`) está 100% isolado da `LocalApiServer`, Workspace UI, SSE e `WorkEngine` (sem bridge `WorkOrder ↔ WorkItem`). | Operador humano não visualiza nem gerencia fluxos multiagentes pela UI; ecossistema Stage 6 fica restrito a CLI/MCP. | Planejar integração explícita (rotas governadas Stage 6, eventos `handoff:*` no SSE, painel na UI e vínculo opcional `workId` no `WorkOrder`) — pode ficar em Stage 6.4 se escopo de merge for somente o núcleo endurecido. | **POST-MERGE (6.4)** |

### Média & Baixa Prioridade P2 / P3 — Backlog Estruturado (Não Bloqueantes para `main`)

| ID | Severidade | Arquivo / Componente | Resumo do Problema | Recomendação |
| --- | --- | --- | --- | --- |
| **P2-1** | P2 | `src/modules/security/redactor.ts:6-26` | Regex não redige `"password": "secret"` em JSON e omite prefixos `gho_`/`ghu_`/`ghs_`/`ghr_`, `ASIA*`, `xox*`, `npm_*`, `ya29.*`, `sk_live_*` e `Basic <b64>`. | Permitir aspas opcionais antes de `[:=]` e expandir catálogo de prefixos de segredos. |
| **P2-2** | P2 | `src/modules/security/prompt-injection-guard.ts:4-49` | Recorte de 40 KB permite bypass por padding em Obsidian (256 KB), MCP (128 KB) e Handoff (5 MB); 6 regexes apenas em inglês; omitido em `mcp` `file.search`/`git.log`/`resources/read` e browser `inspect()`. | Escanear conteúdo em janelas com overlap até o limite do artefato, incluir padrões PT-BR e cobrir todos os retornos externos. |
| **P2-3** | P2 | `src/modules/security/workspace-guard.ts:6-17,118-127` | NTFS Alternate Data Streams (`.env::$DATA`) escapam de `SENSITIVE_BASENAME_PATTERNS`; `hasReparsePointInPathChain()` para em `!existsSync` (ignora symlinks quebrados). | Normalizar/bloquear `:` em segmentos de path (exceto letra de drive Windows) e usar `lstatSync` sem short-circuit em `existsSync`. |
| **P2-4** | P2 | `src/modules/obsidian-bridge/bridge.ts:160-200,274-286,442-516` | Sem verificação de symlink em subpastas do vault ou `docs/adr/`; `importTag: ""` corresponde a todas as notas; walk sem limite de profundidade/arquivos. | Verificar reparse points em toda a cadeia do vault/ADRs, rejeitar `importTag` vazio e impor limites de walk. |
| **P2-5** | P2 | `src/modules/mcp-server/stdio-transport.ts:35-42,69-76`<br>`src/modules/mcp-server/server.ts:128,350-378,562-590,848-878` | `readline` acumula linha ilimitada antes do check de 2 MiB; `resources/read` sem audit/rate-limit; `recentFingerprints` nunca expurga chaves antigas (memory leak); `walk()` ignora `signal.aborted`. | Limitar bytes na camada de stream antes do split por `\n`, aplicar rate-limit/audit a `resources/read`, expurgar `recentFingerprints` e checar `signal.aborted` no walk. |
| **P2-6** | P2 | `src/storage/migrations/001-initial.ts:27-49` | `audit_events` não possui triggers SQLite `BEFORE UPDATE`/`BEFORE DELETE` nem hash chain (`prev_hash`/`event_hash`). | Adicionar migration append-only (`017`) com triggers de imutabilidade em `audit_events` e encadeamento criptográfico opcional. |
| **P2-7** | P2 | `src/modules/handoff-package/service.ts:230-233,529-537` | `verifyPackage()` lê arquivo inteiro antes de checar `stat.size` contra o cap de 5 MB; `exportPackage()` não valida `outputDir`. | Validar `stat.size` antes de ler e restringir `outputDir` via `WorkspaceGuard`/confirmação explícita. |
| **P2-8** | P2 | `src/modules/git-manager/preflight.ts:4,67-83`<br>`src/modules/security/credential-vault.ts:106-140` | Violação de camada (`git-manager` → `storage/database.ts`); `icacls.exe` síncrono em toda chamada Git; `pwsh.exe`/`powershell.exe` síncrono no construtor do vault em todo `SynapseRuntime.create()` no Windows (causa raiz da lentidão nos testes CLI!). | Mover helper de ACL para `security/`, cachear validação do diretório de hooks por processo e fazer detecção lazy do PowerShell no `WindowsCredentialManagerBackend`. |
| **P2-9** | P2 | `src/runtime/runtime.ts`, `src/runtime/project-scope.ts`, `src/modules/work-engine/engine.ts`, `src/cli/program.ts`, `src/modules/local-api/routes*.ts`, `src/storage/repositories/work-repository.ts` | Arquivos e funções monolíticos (até 1.172 LOC / funções de 762 LOC), duplicação de pipeline entre `runtime.ts` e `project-scope.ts`, colisão de nomes `command-analyzer`. | Extrair `ExecutionPipelineFactory`, quebrar `runtime.ts`/`routes.ts` em builders por domínio e renomear `security/command-analyzer.ts` → `shell-command-analyzer.ts`. |
| **P2-10** | P2 | `vitest.config.ts:7`, `tests/integration/work-cli.test.ts`, `tests/e2e/*.test.ts`, `tests/security/adversarial-audit.test.ts` | Margem de timeout apertada (`30000ms`) para testes CLI multi-spawn no Windows (`work-cli.test.ts` estoura sob carga paralela); harness CDP duplicado em 3 testes E2E; `0` usos de `vi.useFakeTimers()` (sleeps reais). | Resolver `P2-8` (detecção lazy do vault), ajustar timeout específico para testes multi-processo CLI, extrair `tests/helpers/cdp.ts` e usar `it.skipIf` explícito. |
| **P3-1** | P3 | `src/modules/local-api/server.ts:87-91`, `routes-stage4.ts:388-393` | `GET /api/briefings/:id/export?format=html` retorna `text/html` sem cabeçalho CSP (`applySecurityHeaders(res, false)`). | Aplicar CSP restritiva (`default-src 'none'; style-src 'unsafe-inline'`) em respostas `text/html` da API. |
| **P3-2** | P3 | `src/modules/windows-integration/startup-manager.ts:33-59` | Invoca `spawnSync` para `schtasks.exe`/`reg.exe` fora de `NodeProcessRunner`/`PolicyEngine`/`AuditService`. | Migrar para `NodeProcessRunner` + gate de governança + auditoria. |
| **P3-3** | P3 | `src/modules/handoff-package/service.ts:651-670`, `biome.json:2`, `src/modules/workspace-ui/*.ts` | Segunda leitura de `manifest.json` em `importPackage()` (TOCTOU); replay ledger desativado com `trustStorePath: null`; `$schema` em `biome.json` (`2.6.8`) desalinhado de `package.json` (`^2.0.0`); ~3.700 LOC de JS/CSS em template strings sem typecheck na Workspace UI. | Passar manifest já verificado em memória, persistir replay ledger em SQLite, alinhar schema do Biome e considerar bundling/cheque leve da UI em etapa futura. |

---

## 7. Problemas de Qualidade e Manutenibilidade (Frente D)

### 7.1 Métricas Quantitativas do Código (`src/` e `tests/`)

| Métrica | Valor Medido | Avaliação |
| --- | --- | --- |
| Arquivos TypeScript em `src/` | `208` (`51.613` LOC) | Crescimento expressivo; sem arquivos órfãos (`0` unreferenced) |
| Arquivos de teste em `tests/` | `55` (`173` casos `it()`) | Boa cobertura por etapa, mas com lacunas de integração cross-layer |
| Dependências de produção (`package.json`) | `4` (`@google/genai`, `commander`, `pino`, `zod`) | **Excelente** — zero bloat |
| Ocorrências de `any` em `src/` | `0` | **Excelente** |
| `@ts-ignore` / `@ts-expect-error` em `src/` | `0` | **Excelente** |
| Chamadas `console.*` em `src/` | `0` | **Excelente** |
| Casts `as unknown as` em `src/` | `77` | Concentrados em `src/storage/repositories/*.ts` (tipagem de linhas `node:sqlite`) — centralizável em helper tipado |
| Blocos `catch {}` silenciosos em `src/` | `31` (84 contando variantes de espaçamento/comentário) | Maioria aceitável em cleanup/JSON fallback, mas 3 ocultam falhas operacionais/segurança (`approval-center.ts:386`, `daemon.ts:94`, `signing-keys.ts:93`) |

### 7.2 Hotspots de Complexidade (Maiores Arquivos e Funções)

| Arquivo | LOC | Função Crítica | LOC da Função |
| --- | --- | --- | --- |
| `src/storage/repositories/work-repository.ts` | `1.172` | Múltiplos agregados (projects/works/tasks/events/approvals) | — |
| `src/runtime/runtime.ts` | `1.141` | `SynapseRuntime.create()` (`:337-1007`) | `671` |
| `src/modules/work-engine/engine.ts` | `1.129` | `WorkEngine.runWork()` (`:477-1022`) | `546` |
| `src/modules/mcp-server/server.ts` | `965` | `SynapseMcpServer.dispatchTool()` (`:458-846`) | `389` |
| `src/storage/repositories/handoff-repository.ts` | `869` | Múltiplos agregados (actors/orders/receipts/verdicts) | — |
| `src/storage/repositories/knowledge-repository.ts` | `850` | Múltiplos agregados (research/knowledge/learning/briefing) | — |
| `src/cli/program.ts` | `840` | `createCliProgram()` (`:54-815`) | `762` |
| `src/modules/agent-gateway/provider-router.ts` | `825` | `invokeText()` / seleção de perfil | — |
| `src/modules/local-api/routes.ts` (+ `stage4`/`stage5`) | `759` (`1.494` total) | `handleApiRoute()` (`:114-758`) | `645` |
| `src/cli/commands/work-commands.ts` | `575` | `registerProjectAndWorkCommands()` (`:51-574`) | `524` |

### 7.3 Qualidade e Confiabilidade da Suíte de Testes

- **Fragilidade de timeout no Windows (`P2-10` + `P2-8`):** `vitest.config.ts:7` fixa `testTimeout: 30000`. Sob carga paralela no Windows, `tests/integration/work-cli.test.ts` (que dispara ~15 subprocessos CLI sequenciais, cada um executando `execFileSync("pwsh.exe"/"powershell.exe")` no construtor do `WindowsCredentialManagerBackend`!) atingiu `37,2s` e falhou por timeout, enquanto isolado passou em `14,67s`. `git-manager.test.ts` (`25,56s`) e `cli.test.ts` (`25,29s`) também operam perigosamente próximos do teto de `30s` (em parte pela execução síncrona de `icacls.exe` a cada chamada Git).
- **Duplicação de harness E2E:** inicialização e protocolo CDP de Chromium estão duplicados em 3 arquivos (`workspace-ui.test.ts`, `autonomous-knowledge-radar.test.ts`, `stage5-knowledge-experience.test.ts`), com `workspace-ui.test.ts:66` usando timeout interno de `45s` maior que o `30s` global do Vitest.
- **Ausência de testes de integração negativa cross-layer:** testes de segurança validaram `ApprovalCenter.revalidateAndConsume()` e `ActorRegistry` isoladamente, mas nenhum teste E2E cobriu a aprovação de um trabalho `HIGH`/`CRITICAL` clicada na Workspace UI (o que teria detectado imediatamente o bug `"human-operator"` vs `"human-owner"` em `P0-2`) nem a tentativa de `WorkEngine.runWork()` com `GEMINI_API_KEY` + `allowPaidProviders: false` (`P0-6`).

---

## 8. Recursos Realmente Disponíveis (Product Readiness — Frente E)

Classificação rigorosa baseada apenas no comportamento verificado em código e testes:

| Área de Produto | Status Real | O Que Realmente Existe vs Lacunas / Dependências Externas |
| --- | --- | --- |
| **Agent System** | `PARTIALLY IMPLEMENTED` | `AgentLoop` + `ToolCallDispatcher` + `WorkEngine` DAG funcionam com ferramentas `shell`/`file`/`git`. Faltam: roteamento via `ProviderRouter`, verificação pós-execução, ferramentas de Computer Use/Knowledge/Research no `ToolRegistry` e Agent Runtime para `WorkOrder`s Stage 6. |
| **Provider Router** | `PARTIALLY IMPLEMENTED` | Módulo robusto isolado (`provider-router.ts`, 8 perfis, local-first, streaming cancel, telemetria), mas desconectado de `WorkEngine`/`AgentLoop`/`AgentGateway`. Depende externamente de Ollama local (`http://127.0.0.1:11434`), endpoint OpenAI-compatible ou `GEMINI_API_KEY`. |
| **AI Usage Manager** | `PARTIALLY IMPLEMENTED` | Não há módulo unificado; métricas estão fragmentadas em `agent_sessions`, `model_telemetry` e `resource_usage`. Nenhum chamador reporta `tokensUsed`/`estimatedCostUsd` ao `ResourceManager` (`tokensUsedToday` sempre `0`; auto-pause inoperante). |
| **Memory System** | `IMPLEMENTED AND VERIFIED` | `MemoryStore` persistente em SQLite com isolamento por projeto, proveniência (`USER_PROVIDED`/`OBSERVED`/`INFERRED`), invalidação, export MD/JSON, UI e ranking no `ContextBridge`. Falta consolidação automática e recuperação semântica de memórias. |
| **Knowledge System** | `PARTIALLY IMPLEMENTED` | `ResearchEngine`, `KnowledgePipeline` (FTS5), `AudiovisualPipeline`, `SqliteSemanticSearchAdapter`, `HybridKnowledgeSearch` e `ObsidianBridge` funcionam via API/UI/CLI, mas estão **desconectados do `ContextBridge`/`WorkEngine`** (`P1-1`). Transcrição/mídia depende de binários externos (`ffmpeg`, `yt-dlp`, `whisper`/API). |
| **Adaptive User Intelligence** | `NOT IMPLEMENTED` | Existe apenas revisão adaptativa restrita a trilhas de estudo (`LearningIntelligenceEngine.applyAdaptiveRevision()` quando nota < 70). Não há perfilamento de estilo, preferências ou inteligência adaptativa global do usuário. |
| **Computer Use** | `PARTIALLY IMPLEMENTED` | `ComputerUseGateway` oferece CDP browser automation + inspeção/screenshot de janelas Windows via PowerShell + UI dedicada. Contudo, não é ferramenta do `AgentLoop`, tem bypasses P0 (`approvedByHuman`, `127.0.0.1`), desktop é somente leitura/screenshot e depende de Chromium/Edge local. |
| **Desktop Integration** | `PARTIALLY IMPLEMENTED` | `WindowsStartupManager` (`schtasks`/HKCU Run) e `WindowsDesktopAdapter` (screenshot/janelas) funcionam no Windows (`IMPLEMENTED BUT NOT VERIFIED IN REAL ENVIRONMENT` para ciclo completo de boot real). Faltam bandeja do sistema (tray), toast notifications nativas, hotkeys globais e shell desktop (Electron/Tauri/WebView2). |
| **MCP** | `IMPLEMENTED AND VERIFIED` | `SynapseMcpServer` + `McpStdioTransport` entregam JSON-RPC 2.0 STDIO com 17 tools, resources, prompts, principal não-HUMAN server-side, rate/flood limit e auditoria. **Ressalva crítica:** precisa corrigir `P0-8` (delegar a `GitManager`/`FileManager`/`PolicyEngine`) e `P1-11` (drenagem no EOF) antes do merge. |
| **Multi-User** | `NOT IMPLEMENTED` | Arquitetura estritamente single-owner local. `LocalApiServer` usa token único de processo sem contas, login, sessões RBAC ou isolamento multi-tenant. |
| **Cloud / Local Architecture** | `IMPLEMENTED AND VERIFIED` (Local-First) / `NOT IMPLEMENTED` (Cloud Sync) | Núcleo local-first SQLite + `127.0.0.1` + Ollama/OpenAI-compatible está funcional (após correção do vazamento `allowPaidProviders` em `P0-6`). Sem sincronização em nuvem, autenticação remota ou workers distribuídos (por decisão arquitetural atual). |
| **Setup Assistant** | `NOT IMPLEMENTED` | Não há assistente interativo de primeira execução no CLI nem na UI (apenas banner estático em `views-ops.ts:20` e diagnóstico read-only em `AutonomousDiagnosticsService`). |
| **Integration Wizard** | `NOT IMPLEMENTED` | Não há fluxo guiado para configurar Ollama, Gemini/Vault, clientes MCP (Antigravity/Claude/Cursor), GitHub ou caminho do Obsidian Vault (Obsidian sequer tem configuração persistida ou tela na UI). |
| **Permission Center** | `PARTIALLY IMPLEMENTED` | `ApprovalCenter`, `.synapse/policy.jsonc` e tela `Activity & Audit` existem, mas: aprovação `HIGH`/`CRITICAL` na UI está quebrada (`"human-operator"` → 403), não há UI para gerenciar políticas ou `ActorRegistry`, e aprovações de Computer Use/Scheduler não convergem nele. |
| **User Experience** | `PARTIALLY IMPLEMENTED` | SPA embarcada zero-build com 16 views, tema claro/escuro, Command Center (`Ctrl+K`), DAG SVG, Kanban e SSE. Faltam views de Stage 6/Obsidian, console de chat streaming, seleção de provedor/estratégia ao rodar works, onboarding e correção do botão de aprovação `HIGH`/`CRITICAL`. |

---

## 9. Limitações Técnicas e Operacionais Conhecidas

1. **Dependência de binários externos não empacotados:** Ollama (LLM/embeddings locais), Chromium/Edge (Computer Use e testes E2E de UI), `ffmpeg`/`yt-dlp`/Whisper (Audiovisual), `git` e PowerShell 5.1/`pwsh` + Win32 DPAPI (`advapi32.dll` somente Windows para `CredentialVault`).
2. **Escopo estritamente local (`127.0.0.1`):** A `LocalApiServer` não possui TLS, autenticação multi-usuário, expiração/rotação de sessão nem RBAC; qualquer exposição externa (túnel/LAN) permanece proibida.
3. **Sem execução autônoma de `WorkOrder`s:** O ecossistema multiagente Stage 6 coordena ordens, recibos, vereditos e pacotes assinados, mas depende de invocação externa (MCP STDIO / CLI / API TS) para cada etapa.
4. **Sem verificação real em ambiente com provedor externo ativo:** Testes automatizados validam Ollama/OpenAI/Gemini/CDP/YouTube com stubs/servidores locais mockados; integração end-to-end com APIs externas reais e Obsidian Desktop aberto em produção permanece `IMPLEMENTED BUT NOT VERIFIED IN REAL ENVIRONMENT`.
5. **Notificações apenas in-app:** `NotificationCenter` grava em SQLite e emite SSE; `externalOptIn` é apenas flag persistida sem canal OS/webhook/e-mail implementado.

---

## 10. Riscos Priorizados

| Nível | Risco | Probabilidade / Impacto | Origem |
| --- | --- | --- | --- |
| **CRÍTICO** | **Comprometimento completo do controle local e aprovações humanas** via encadeamento `GET /` (token leak) + `decidedBy: "human-owner"` + `/tasks/:id/approve` + `ComputerUse` (`127.0.0.1`). | Alta / Crítico | `P0-1`, `P0-2`, `P0-3`, `P0-4`, `P0-7` |
| **CRÍTICO** | **RCE e adulteração de confiança criptográfica via agente MCP ou arquivo:** `.git/config` malicioso via `synapse.git.*` e sobrescrita de `.synapse/handoff-trust-store.json` sob política `AUTO`. | Média / Crítico | `P0-5`, `P0-8`, `P1-2`, `P1-3` |
| **CRÍTICO** | **Custo inesperado e vazamento de dados para nuvem paga** com `allowPaidProviders: false` sempre que `GEMINI_API_KEY` estiver configurada no ambiente. | Alta / Alto | `P0-6`, `P1-9` |
| **ALTO** | **Instabilidade de runtime em uso contínuo:** race condition no `runtime.close()`, self-deadlock de 5s no daemon, perda de respostas MCP no EOF e split-brain de aprovações. | Média / Alto | `P1-10`, `P1-11`, `P1-13` |
| **ALTO** | **Falsa percepção de integração funcional:** base de conhecimento (Etapas 4/5) desconectada do `WorkEngine`, orçamento diário de tokens travado em `0` e botão de aprovação `HIGH`/`CRITICAL` quebrado na UI. | Alta / Alto | `P0-2`, `P1-1`, `P1-9` |
| **MÉDIO** | **Erosão de manutenibilidade e regressões silenciosas:** arquivos de >1.000 LOC, pipeline duplicado em `project-scope.ts`, 3.700 LOC de UI sem typecheck e testes CLI no limite de timeout no Windows. | Alta / Médio | `P2-8`, `P2-9`, `P2-10` |

---

## 11. Recomendações Priorizadas (Plano de Remediação Pré-Merge)

> **Atenção:** Conforme a Regra 10 da Stage 6.3, **nenhum arquivo de código ou teste foi modificado durante esta auditoria**. Este plano aguarda autorização explícita do usuário para execução em uma etapa dedicada de remediação (Stage 6.3.1 / Pre-Merge Hardening) sobre a mesma branch `handoff/synapse-continuity-20261204`.

### Fase 1 — Obrigatória Antes do Merge na `main` (Fechar Todos os 8 P0)

1. **Endurecer autenticação e governança da `LocalApiServer` (`P0-1`, `P0-2`, `P0-7`):**
   - Remover emissão automática de cookie + CSRF em `GET /` (adotar bootstrap one-time `/auth/exchange` com token impresso no terminal/launcher).
   - Vincular sessão autenticada da UI a um `ActorPrincipal` verificado no servidor (`human-owner`), rejeitando `body.decidedBy`/`body.actor` vindos do cliente e corrigindo `views-ops.ts:488`.
   - Redirecionar `POST /api/works/:workId/tasks/:taskId/approve|deny` pelo `ApprovalCenter.decide()`.
   - Proteger `POST /api/media/process-file` com `WorkspaceGuard`, impedir mutação de chaves reservadas `handoff.ed25519.*` via `/api/vault/credentials`, e exigir `AuditService` + gate de política/aprovação nas rotas `HIGH`/`CRITICAL`.
2. **Ativar consumo criptográfico de aprovações (`P0-3`):**
   - Conectar `ApprovalCenter.revalidateAndConsume()` dentro de `WorkEngine.runWork()` com validação do SHA-256 real do payload da tarefa.
3. **Fechar bypasses do `ComputerUseGateway` (`P0-4`):**
   - Remover `127.0.0.1`/`localhost` da `DEFAULT_DOMAIN_POLICY`, restringir `openSession()` à interseção da política global, substituir `approvedByHuman` booleano por `approvalId` consumido via `ApprovalCenter` e manter bloqueio pós-redirect em domínios bloqueados/protocolos inválidos.
4. **Proteger o Trust Store Ed25519 (`P0-5`):**
   - Adicionar `.synapse/handoff-trust-store.json` (e metadados internos `.synapse/*.json*`) às regras protegidas de `WorkspaceGuard` e `PolicyEngine` (`DENIED` para agentes) e adicionar verificação de integridade (SQLite ou HMAC vinculado ao `CredentialVault`).
5. **Enforçar `allowPaidProviders: false` no `AgentGateway` (`P0-6`):**
   - Bloquear provedores pagos/cloud em `AgentGateway.generateInteraction()` quando `allowPaidProviders === false`, tornar `defaultProviderId` sincronizado com `ProviderManager`/`ProviderRouter` e ajustar o fallback do `AgentLoopTaskExecutor`.
6. **Alinhar `SynapseMcpServer` a `GitManager`, `FileManager` e `PolicyEngine` (`P0-8`):**
   - Reutilizar `buildSafeGitGlobalArgs()`, `inspectGitRepository()`, `--no-ext-diff --no-textconv`, checagem de hardlink e leitura limitada por `fd`, além de injetar `PolicyEngine` para aplicar `.synapse/policy.jsonc` nas tools MCP.

### Fase 2 — Fortemente Recomendada Antes do Merge (Fechar P1 de Segurança, Ciclo de Vida e Integração)

7. **Hardening criptográfico e de autoridade (`P1-2`, `P1-3`, `P1-4`, `P1-5`, `P1-6`, `P1-7`, `P1-8`):**
   - `requireSignature: true` por padrão no `HandoffPackageService`; `operatorActorId` obrigatório + bloqueio de des-revogação + remoção da chave privada no Vault; governança de `synapse.verify.run`; autorização estrita no `ActorRegistry`/`ApprovalCenter`; classificação server-side de risco e vínculo de `receiptId` no `HandoffLedger`; elevar `git.merge` para `HUMAN_APPROVAL`; rotear `WindowsDesktopAdapter` via `NodeProcessRunner` e redatar/aprovar capturas de desktop.
8. **Consertar ciclo de vida, concorrência e integridade transacional (`P1-10`, `P1-11`, `P1-12`, `P1-13`):**
   - Shutdown ordenado (`async close()`), fix do self-deadlock de 5s no `SynapseDaemon`, drenagem in-flight no `McpStdioTransport`, fix de retry/keep-alive na `LocalApiServer`, sincronia `ProviderManager ↔ AgentGateway`, transação SQLite no `ApprovalCenter` e isolamento de exceção no `SynapseEventBus`.
9. **Reconectar Knowledge e Telemetria de Custo/Autonomia (`P1-1`, `P1-9`):**
   - Injetar `hybridSearch` no `ContextBridge` e usar `buildContextWithKnowledge()` no `WorkEngine`; reportar tokens/custo ao `ResourceManager`; respeitar modo do daemon no `PersistentScheduler` e auditar execuções autônomas.
10. **Adicionar testes de regressão cross-layer** cobrindo cada P0/P1 corrigido (incluindo UI HIGH/CRITICAL approval, `allowPaidProviders: false` em `WorkEngine`, `revalidateAndConsume()`, MCP `.git/config` malicioso, trust store protection e shutdown com sessão browser ativa).

### Fase 3 — Pós-Merge (Stage 6.4 — Manutenibilidade, Performance e Produto)

11. **Otimização Windows & Confiabilidade de Testes (`P2-8`, `P2-10`):** detecção lazy do PowerShell no `WindowsCredentialManagerBackend`, cache de `icacls`/hooks dir por processo, remoção da violação de camada `git-manager → storage`, extração de `tests/helpers/cdp.ts`.
12. **Hardening de defesa em profundidade (`P2-1`–`P2-7`, `P3-1`–`P3-3`):** regex JSON e novos prefixos no `Redactor`, scan em janelas no `PromptInjectionGuard`, proteção NTFS ADS/dangling symlink no `WorkspaceGuard`, symlinks no `ObsidianBridge`, triggers de imutabilidade em `audit_events`, CSP em briefing HTML.
13. **Decomposição estrutural e exposição Stage 6 (`P1-14`, `P2-9`):** extrair `ExecutionPipelineFactory`, quebrar `runtime.ts`/`routes.ts`, expor Stage 6 na API/SSE/UI e criar ponte `WorkOrder ↔ WorkItem`.

---

## 12. Decisão Final de Prontidão para Integração

### Classificação Selecionada

> **`C. NOT READY — ARCHITECTURAL OR SECURITY BLOCKERS`**

### Justificativa Objetiva

Embora a fundação estática do SYNAPSE (grafo acíclico, kernel puro, tipagem estrita, zero bloat, 3 jobs verdes no CI) seja sólida, os **8 bloqueadores P0** verificados diretamente em código invalidam garantias centrais declaradas em `AGENTS.md` §1 e §6 (`allowPaidProviders: false`, aprovação exclusiva por `HUMAN` verificado no servidor, confiança criptográfica Ed25519, proteção contra `.git/config` malicioso e isolamento da API local). Mesclar a branch `handoff/synapse-continuity-20261204` na `main` antes de remediar ao menos toda a **Fase 1 (P0-1 a P0-8)** e os itens críticos de ciclo de vida/segurança da **Fase 2** introduziria bypasses exploráveis e uma regressão funcional ativa na aprovação humana da Workspace UI.

### Critérios Objetivos de Saída (para Reclassificação para `A. READY FOR HUMAN MERGE REVIEW`)

1. Todos os **8 bloqueadores P0 (`P0-1` a `P0-8`)** remediados com testes automatizados de regressão negativos e positivos.
2. Itens críticos **P1 (`P1-1` a `P1-13`)** remediados (ou explicitamente aceitos com mitigação documentada pelo proprietário humano).
3. Validação completa local e no GitHub Actions (Linux + Windows): `npm run typecheck`, `npm run lint`, `node scripts/audit-deps.mjs`, `npm run build` e `npm test` **100% verdes sem timeouts**.
4. Atualização de `docs/continuity/PROJECT_STATE.md`, `docs/continuity/SESSION_HANDOFF.md` e `docs/continuity/KNOWN_LIMITATIONS.md` após a remediação autorizada.
