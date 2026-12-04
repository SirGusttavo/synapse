# 07 — Roadmap Técnico e Critérios de Aceitação do MVP

## 1. Alinhamento Arquitetural Crítico: Segurança Incremental

O roadmap estrutural do produto organiza o desenvolvimento em 6 fases (Fase 0 a Fase 5), com dedicação explícita à segurança na **Fase 4**. Ao mesmo tempo, o projeto estabelece como regra inegociável que **a segurança deve fazer parte da arquitetura desde o primeiro commit**.

Para evitar qualquer conflito entre essas diretrizes, o plano adota **Segurança Incremental**:

- **Fases 1, 2 e 3 (Security Baseline ativa desde o dia 1):** os contratos `IPolicyEngine`, `IApprovalHandler`, `IAuditLogger`, `WorkspaceGuard`, `EnvSanitizer`, `Redactor` e bloqueios de operações destrutivas já nascem integrados ao `Execution Engine`, `File Manager` e `Git Manager`.
- **Fase 4 (Endurecimento Completo de Segurança e Governança):** expande a baseline com política configurável completa por arquivo, fluxo interativo rico de aprovações condicionais, proteção reforçada de credenciais, controles avançados de processos/recursos, consulta completa de auditoria e suíte dedicada de testes adversariais de segurança.

---

## 2. Roadmap Técnico Detalhado

### FASE 0 — Discovery e Arquitetura *(Concluída e Aprovada)*
- [x] Inspeção do ambiente local (Windows 11, Node.js v26.13.0, npm 11.20.0, PowerShell 7.7/5.1, Git 2.54, GCM autenticado).
- [x] Inicialização do repositório Git na branch `main` e configuração do remoto `origin`.
- [x] Documentação completa: visão, requisitos (RF/RNF), arquitetura, diagramas, estrutura de diretórios, stack, matriz de permissões, riscos, roadmap, critérios do MVP e decisões aprovadas (D-01 a D-06).

---

### FASE 1 — Core e Execução Controlada *(Concluída, Auditada e Publicada)*
- [x] Bootstrap do projeto TypeScript (`strict`, ESM), `package.json`, `tsconfig.json`, `vitest.config.ts`, `biome.json`, `.gitignore` e `.env.example`.
- [x] Camada `config` (JSON/JSONC + `.env` isolado + Zod) e persistência SQLite (`node:sqlite` + migrations v1).
- [x] Security Baseline e Auditoria (`PolicyEngine`, `CommandAnalyzer`, `WorkspaceGuard`, `EnvSanitizer`, `Redactor`, Pino + `audit_events`).
- [x] `Execution Engine` (`ToolRegistry`, `NodeProcessRunner` com `shell: false`, timeout, `AbortSignal`, truncamento por byte e encerramento de árvore no Windows).
- [x] `Shell Manager` + `PowerShellAdapter` (`pwsh.exe` prioritário, UTF-8 forçado, wrapper isolado via Base64 e propagação fiel de códigos de saída).
- [x] `Task Manager` (criação de tarefa, máquina de estados validada e cancelamento).
- [x] CLI funcional (`synapse exec`, `synapse status`, `synapse audit`, `synapse config`) consumindo `SynapseRuntime` desacoplado.
- [x] Auditoria técnica e de segurança concluída com suíte adversarial (`tests/security/adversarial-audit.test.ts`).

---

### FASE 2 — Sistema de Arquivos e Git *(Concluída, Auditada e Publicada)*
- [x] `WorkspaceLock` (RWLock justo FIFO por workspace canônico no mesmo processo Node.js, leituras concorrentes e mutações exclusivas com suporte a `AbortSignal`).
- [x] Amarração criptográfica de parâmetros (`inputDigest` SHA-256 em `AuthorizedOperation`) e revalidação pré-mutação (`PolicyEngine.revalidateAuthorized`).
- [x] `File Manager` tipado (`file.list`, `file.read`, `file.create`, `file.edit`, `file.search`, `file.move`, `file.delete`) com escrita atômica, detecção de binários, proteção contra hardlinks/reparse points e confinamento via `WorkspaceGuard` sem depender de `shell.exec`.
- [x] `Git Manager` tipado (`git.status`, `git.diff`, `git.log`, `git.branch`, `git.tag`, `git.init`, `git.clone`, `git.checkout`, `git.add`, `git.commit`, `git.pull`, `git.push`, `git.merge`) via `NodeProcessRunner` com `shell: false`.
- [x] `GitPreflight` com defesa contra *option injection*, bloqueio de configurações locais maliciosas (`.git/config`), bloqueio de commit de arquivos sensíveis e contenção obrigatória de hooks em diretório externo controlado pelo SYNAPSE.
- [x] Subcomandos CLI `synapse file` e `synapse git` + testes de integração, concorrência e auditoria complementar aprovados no Vitest.

---

### FASE 3 — Agent Gateway e Ciclo Agêntico *(Concluída e Auditada Localmente — Aguardando Revisão)*
- [x] Interface `IAgentProvider` e modelos normalizados (`AgentStep`, `AgentFunctionToolDefinition`, `AgentInteractionRequest`, `AgentInteractionResponse`).
- [x] Persistência de sessões, etapas de protocolo e chamadas de ferramentas no SQLite (`agent_sessions`, `agent_steps`, `agent_tool_calls` via migration `002-agent-sessions`), com endurecimento de DACLs NTFS no Windows via `icacls.exe` (`/inheritance:r /grant:r` restrito ao proprietário, `SYSTEM` e `Administrators` com herança `(OI)(CI)F` para `synapse.db`, `-wal`, `-shm` e `-journal`).
- [x] `ToolSchemaConverter` convertendo schemas Zod v4 (`io: "input"`) para JSON Schema compatível com o Gemini e mapeamento explícito reversível (`file.read` $\leftrightarrow$ `file__read`) com detecção de colisão.
- [x] Implementação do **`GeminiProvider`** (`D-01`: SDK oficial `@google/genai`, **Interactions API `ai.interactions.create`** em modo stateless `store: false`, modelo padrão `gemini-3.8-flash` configurável) com classificação de erros, timeouts e retries controlados exclusivamente pelo `AgentGateway`.
- [x] `ContextManager` com preservação integral de `thought` (incluindo `signature` opaca intocada por regex redaction), `function_call` e `function_result`, truncamento inteligente por ciclos completos, reconciliação de ciclos interrompidos e omissão estrita de `thought`/`signature` em logs e CLI.
- [x] `ToolCallDispatcher` e `AgentLoop` completos (execução sequencial via `TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine`, deduplicação persistente vinculada ao digest **SHA-256 (`args_digest`)** dos argumentos originais validados e canonicalizados em memória antes da redaction, bloqueio de reexecução automática de chamadas `IN_PROGRESS`/`INDETERMINATE` e controle de tokens/iterações).
- [x] Comandos CLI `synapse agent run` e `synapse agent sessions` + testes unitários, de integração e adversariais de segurança (com testes reais de API estritamente *opt-in* via `SYNAPSE_LIVE_GEMINI_TESTS=1`).

---

### ETAPA 1 — Estabilização Estrutural, Desacoplamento do Kernel e Preparação para Evolução *(Concluída Localmente)*
- [x] Análise visual e comparativa das 9 referências de produto documentada em [`docs/design/visual-reference-analysis.md`](design/visual-reference-analysis.md).
- [x] Estabilização SQLite: `PRAGMA busy_timeout = 5000`, `ALL_MIGRATIONS` centralizado sem ciclo, migration `003-session-indexes` (`idx_tasks_session_id`, `idx_audit_session_id`), `AuditQueryFilter.sessionId` + `synapse audit --session` e testes de concorrência/`SQLITE_BUSY`.
- [x] Separação entre `src/kernel/` (contratos puros com 0 dependências internas) e `src/runtime/` (*composition root*), eliminando o ciclo `core <-> modules/*`.
- [x] Extração de `src/modules/git-validators/` (depende apenas de `src/kernel/`), eliminando o ciclo `security <-> git-manager`, com endurecimento de permissões do diretório externo vazio de hooks.
- [x] Modularização do `PolicyEngine` via `OperationPolicyRegistry` e suporte a `.synapse/policy.jsonc` validado com Zod `.strict()` (*fail-closed*, precedência *most-restrictive wins*, proteção contra escalação de privilégio).
- [x] Ampliação do `Redactor` e `EnvSanitizer` para blocos PEM de chaves privadas (multiline/truncados) e JWTs avulsos sem falsos positivos.
- [x] Desacoplamento do contrato `IAgentProvider` (`ProviderMetadata` com `maxContextTokens: number | null`, `provider_state` opaco e encapsulamento de `store: false` no `GeminiProvider`).
- [x] Preservação de `ExecutionResult.data` sanitizado (`redactValue`) e limitado por `maxToolResultChars` do `ExecutionEngine` até o `ToolCallDispatcher`/`AgentLoop`.
- [x] Alinhamento de versão (`SYNAPSE_VERSION = "0.3.0"` e `package.json`), ADRs (`docs/adr/ADR-001..003`) e blueprint técnico da Etapa 2 (`docs/09-preparacao-etapa-2.md`).

---

### ETAPA 2 — Work Management & Context Architecture *(Concluída Localmente com Projetos Sintéticos Isolados)*
- [x] `ProjectRegistry` + Migration `004-projects` com validação de diretório canônico, rejeição de symlinks/UNC, `.synapse/policy.jsonc` *fail-closed*, redaction e isolamento entre projetos.
- [x] `WorkRepository` + Migration `005-work-management` (`work_items`, `work_tasks`, `work_task_attempts`, `work_events`) com máquinas de estado fechadas, transações `BEGIN IMMEDIATE`, controle otimista CAS (`version`), validação de dependências e eventos/tentativas idempotentes.
- [x] `Planner` agnóstico de provedor (`IPlanStrategy`, `DeterministicPlanStrategy` offline, validação estrita `WorkPlanSchema` + detecção de ciclos DAG via DFS, proteção contra chamadas de rede sem opt-in).
- [x] `MemoryStore` + Migration `006-memory-store` (8 categorias por projeto, origem `OBSERVED`/`INFERRED`/`USER_PROVIDED`, redaction pré-persistência, invalidação lógica e exportação Markdown).
- [x] `ContextBridge` com `RelevancePriorityRecencyStrategy`, orçamento estrito `maxChars`, exclusão de fontes sensíveis e rastreabilidade de seções incluídas/truncadas.
- [x] `WorkEngine` + `ProjectExecutionScopeFactory` reutilizando `AgentLoop -> ToolCallDispatcher -> TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine` em escopo isolado por projeto, sem fallback pago.
- [x] `WorkRecoveryService` para recuperação pós-queda sem reexecução automática de tarefas com efeitos colaterais ou tool calls `INDETERMINATE`, com reconciliação humana explícita e teste integrado obrigatório de reinicialização em SQLite em disco.
- [x] Subcomandos CLI `synapse project` (`add`, `list`, `show`, `archive`) e `synapse work` (`create`, `list`, `show`, `plan`, `status`, `run`, `pause`, `resume`, `reconcile`, `cancel`, `history`) + docs `10`–`12` e ADRs `004`–`006`.
- [ ] Integração e validação em projeto externo real específico (ex.: THE CUBE) — *pendente de acesso explícito ao diretório e contexto em etapa posterior*.

---

### ETAPA 3 — Operational Workspace & Local Intelligence *(Concluída Localmente)*
- [x] Migration `007-stage3-workspace` (`provider_configs`, `credential_registry`, `work_approvals`) + contratos Stage 3 em `src/kernel/stage3-types.ts`.
- [x] CLI completo de memória `synapse memory` (`list`, `search`, `show`, `add`, `update`, `invalidate`, `export`) e rastreabilidade detalhada no `ContextBridge` (`selectionReasons` e `excludedItems`).
- [x] **OS Credential Vault** (`WindowsCredentialManagerBackend` via Win32 `advapi32.dll`/STDIN com DPAPI + `UnavailableCredentialBackend` *fail-closed* sem fallback em claro).
- [x] Provedores locais agnósticos (`OllamaProvider` com verificação real de capacidades via `/api/show`, `OpenAICompatibleProvider` e `ProviderManager`) sem fallback silencioso para APIs pagas.
- [x] `CommandAnalyzer` determinístico (NL → intenção, risco, consultas embasadas sem efeito colateral, propostas `WorkPlan` com aprovação explícita) e `ApprovalCenter` persistente com prevenção de autoaprovação.
- [x] Local API segura em `127.0.0.1` (`Host`/`Origin`, cookie `HttpOnly; SameSite=Strict` + `X-Synapse-CSRF`, CSP estrita, validação Zod `.strict()`, redaction e SSE `/api/events/stream`).
- [x] **Operational Workspace UI (`synapse ui`)** com 8 áreas (`Overview`, `Projects`, `Workspace` Lista+Kanban, `Task Planner` com grafo DAG SVG + Dual-Ledger + Context Inspector, `Memory Center`, `Activity & Audit` + Approval Center, `Providers`, `Settings & Vault`), Global Command Center (`Ctrl+K`), Dark/Light Mode e suíte E2E em Chromium real via CDP.
- [x] Documentação `docs/13`–`14` e ADRs `007`–`009`.

---

### ETAPA 4 — Autonomous Operations & Knowledge Intelligence *(Concluída Localmente)*
- [x] Contratos Stage 4 no `src/kernel/stage4-types.ts` + erros dedicados (`DaemonError`, `SchedulerError`, `ResearchError`, `KnowledgeError`, `LearningError`, `ResourceLimitError`) mantendo `KERNEL_OUTGOING: []` e `MODULE_CYCLES: []`.
- [x] Migrations `008-autonomy-scheduler`, `009-research-knowledge` (com tabela virtual nativa **SQLite FTS5** `knowledge_fts`), `010-learning-intelligence` e `011-briefings-notifications` + repositórios tipados.
- [x] `ProcessLeaseManager` (leases multi-processo em SQLite com heartbeat e expiração determinística), `SynapseDaemon` single-instance (`synapse daemon run|start|stop|status|logs`), `PersistentScheduler` (`ONCE|INTERVAL|DAILY|WEEKLY|EVENT`, missed-run policies, chaves de idempotência, retries/backoff, roteamento exclusivo ao `WorkEngine`), `AutonomyPolicyEngine` (`OBSERVE|PREPARE|EXECUTE`) e `ResourceManager` (`allowPaidProviders: false` por padrão).
- [x] `ResearchEngine` extensível (`RSS`, `ATOM`, `OFFICIAL_DOCS`, `TECH_BLOG`, `GITHUB_REPO`, `YOUTUBE_CHANNEL`, `YOUTUBE_PLAYLIST`, `URL`, `USER_DOCUMENT`), monitoramento respeitoso do YouTube (feeds Atom + legendas disponíveis) e honestidade estrita de `ContentAccessMode` sem bypass de DRM/paywall/CAPTCHA.
- [x] `KnowledgePipeline` incremental com deduplicação SHA-256, versionamento (`knowledge_versions`), separação `sourceFacts` vs `modelInterpretations` (Zod), relações entre conceitos, busca FTS5 nativa (BM25) e contrato de extensão `ISemanticSearchAdapter`.
- [x] `LearningIntelligenceEngine` com `LearningGoal`, `StudyPlan` fundamentado apenas em itens reais da Knowledge Library (com disclaimer de estimativa de horas), geração/avaliação de exercícios por rubrica, `CompetencyStatus` baseado em evidência e `AdaptiveLearning` com revisões registradas.
- [x] `DailyBriefingService` (`SYNAPSE — DAILY BRIEFING` com fontes verificáveis, comparativo de períodos e exportação Markdown/HTML), `NotificationCenter` priorizado (`externalOptIn: false`) e orquestrador **Autonomous Knowledge Radar** (`src/modules/knowledge-radar/`) validado tanto em E2E sintético (com restart + Chromium) quanto com 4 fontes reais públicas da internet.
- [x] Expansão da Workspace UI (`Autonomy & Ops`, `Research & Knowledge`, `Learning Center`, `Daily Briefing`), Local API/SSE Stage 4, CLI (`daemon`, `schedule`, `radar`, `briefing`), documentação `docs/15`–`16` e ADRs `010`–`012`.

---

### ETAPA 5 — Local Intelligence, Multimodal Understanding & Computer Use *(Concluída Localmente)*
- [x] Contratos Stage 5 em `src/kernel/stage5-types.ts`, erros dedicados e Migrations `012`–`015` (`model_routing_rules`, `model_telemetry`, `long_term_goals`, `media_assets`, `knowledge_embeddings`, `semantic_search_config`, `computer_use_policies`, `browser_sessions`, `computer_use_actions`, `windows_startup_config`).
- [x] **Frente A (Local AI Intelligence):** `ProviderRouter` (8 perfis `ModelTaskProfile`, telemetria real, bloqueio estrito `allowPaidProviders=false`), streaming NDJSON/SSE + cancelamento e endpoints de embeddings em `OllamaProvider`/`OpenAICompatibleProvider`, `LlmAssistedPlanStrategy` e `LlmAssistedCommandAnalysisStrategy` com validação Zod/DAG e guardrails não contornáveis.
- [x] **Frente B (Audiovisual Intelligence):** `AudioEnvironmentInspector` (detecção real de FFmpeg/FFprobe/Whisper + catálogo de modelos sem auto-download), `LocalWhisperTranscriptionProvider` (`whisper.cpp`, `faster-whisper`, `openai-whisper` via `shell: false`) e `AudiovisualPipeline` (timestamps reais, status `PARTIAL`, análise estruturada, proveniência honesta e ingestão FTS5).
- [x] **Frente C (Semantic Knowledge):** `SqliteSemanticSearchAdapter` (vetores locais em SQLite com deduplicação por hash, detecção `STALE`/`INCOMPATIBLE` e isolamento por projeto), `HybridKnowledgeSearch` (FTS5 + vetores + recência + afinidade + proveniência + fallback `FTS_ONLY` + `matchReasons`) e `ContextBridge.buildContextWithKnowledge()`.
- [x] **Frente D (Computer Use):** `ComputerUseGateway`, `CdpBrowserDriver` nativo via Chromium/Edge CDP (perfis temporários isolados, downloads bloqueados), `WindowsDesktopAdapter`, `DomainPolicyGuard` pós-redirect, `PromptInjectionGuard`, verificação pós-ação e integração com `ApprovalCenter`.
- [x] **Frente E (Windows System Integration):** `WindowsStartupManager` opt-in sem elevação (`schtasks.exe /RL LIMITED` + fallback `HKCU\Run`), CLI `daemon install-startup|uninstall-startup|startup-status`, e `runControlledBootRecovery()`.
- [x] **Frente F & Expansões:** `GoalManager`, `AutonomousDiagnosticsService`, `AutonomousKnowledgeRadar.runKnowledgeExperience()` (8 etapas ponta a ponta), `DailyBriefingService` expandido, Local API/SSE Stage 5, CLI (`media`, `semantic`, `browser`, `diagnostics`), 4 novas telas UI (`Intelligence Center`, `Audio & Video Studio`, `Computer Use`, `System & Goals` + Hybrid Explorer), documentação `docs/17`–`18` e ADRs `013`–`015`.

---

### ETAPA 6+ — Validação em Projetos Reais, UI Automation Completa e Multi-Plataforma
- **Escopo técnico planejado (ainda não implementado):**
  - Validação assistida e Project Intelligence em projetos externos reais quando disponibilizados explicitamente (ex.: THE CUBE).
  - Backends nativos de OS Credential Vault para macOS Keychain e Linux Secret Service (atualmente *fail-closed* `unavailable` fora do Windows).
  - Execução real end-to-end com servidor Ollama e binários `whisper.cpp`/`ffmpeg` instalados no host do operador.
  - Evolução da camada Windows Desktop UI Automation para interação controlada por elementos semânticos (com aprovação humana e verificação visual contínua).
  - Registro de inicialização multi-plataforma (systemd / launchd) sob opt-in explícito.
- **Critério de conclusão:** validação integral com novos testes unitários, integração e segurança.

---

### FASE 5 — Expansão Pós-MVP *(Avaliada após validação do MVP)*
- Novos provedores de IA no `Agent Gateway` (os outros dois entre Anthropic / OpenAI / Gemini + suporte a endpoints locais *OpenAI-compatible* como Ollama).
- Novos adaptadores no `Shell Manager` (`BashAdapter`, `ZshAdapter`) e validação em Linux/macOS.
- Integração com GitHub API (`@octokit/rest`) para automações de PRs/Issues.
- Arquitetura de plugins extensíveis e avaliação de interoperabilidade **MCP** (Model Context Protocol).
- Orquestração de múltiplos agentes com coordenação de workspaces/locks.
- Interface gráfica (Web ou Desktop) consumindo o núcleo e o barramento de eventos sem acoplamento.
- Execução isolada em sandboxes (containers / AppContainer / WSL2) e execução remota se tecnicamente justificada.

---

## 3. Critérios de Aceitação do MVP

O MVP do **SYNAPSE** (conclusão da Fase 4) será considerado **entregue e funcional** somente quando **todos** os critérios abaixo forem verificados empiricamente:

| ID | Critério de Aceitação | Forma de Verificação |
| :--- | :--- | :--- |
| **CA-01** | **Ciclo Agêntico Completo:** o SYNAPSE recebe um objetivo via CLI, comunica-se com o provedor de IA configurado, interpreta ao menos uma chamada de ferramenta (*tool calling*), executa a operação localmente e devolve o resultado real ao agente até a resposta final. | Teste automatizado ponta a ponta (mock provider) + validação real com chave de API do provedor escolhido. |
| **CA-02** | **Execução Controlada com PowerShell:** executa comandos autorizados no PowerShell no Windows capturando corretamente `stdout`, `stderr`, código de saída real e respeitando `timeout` com encerramento completo de processos filhos. | Testes de integração reais no Windows (`pwsh`) incluindo teste de timeout e árvore de processos. |
| **CA-03** | **Gerenciamento Seguro de Arquivos:** lista, lê, cria, edita, pesquisa e move arquivos dentro do workspace, bloqueando tentativas de leitura/escrita fora da raiz (incluindo `..`, caminhos absolutos externos, symlinks e arquivos `.env`/chaves). | Testes de integração e suíte `tests/security/`. |
| **CA-04** | **Operações Git Controladas:** executa operações de leitura (`status`, `diff`, `log`) automaticamente, exige aprovação/validação em mutações configuradas (`commit`, `push`) e bloqueia por padrão `git push --force`, `git reset --hard` e `git clean -fd`. | Testes de integração em repositório Git temporário + testes de política. |
| **CA-05** | **Motor de Permissões e Aprovação Humana:** operações classificadas como `HUMAN_APPROVAL` ou `CONDITIONAL` (quando aplicável) pausam a tarefa, exibem contexto claro na CLI e respeitam fielmente aprovação ou negação do operador, informando o agente em caso de recusa. | Testes automatizados com `MockApprovalHandler` + teste interativo na CLI. |
| **CA-06** | **Histórico e Auditoria Sem Vazamentos:** toda operação (autorizada, falhada ou negada) é persistida no SQLite com metadados completos e pode ser consultada pela CLI; nenhuma API key, senha ou token aparece em logs, banco de auditoria ou ambiente dos subprocessos. | Testes automatizados de auditoria e testes adversariais de redaction/env scrubbing. |
| **CA-07** | **Orquestração e Concorrência Segura:** o `Task Manager` mantém estados consistentes, permite cancelamento de tarefas e evita execução simultânea conflitante de operações mutáveis no mesmo workspace. | Testes unitários de máquina de estados e testes de concorrência com `WorkspaceLock`. |
| **CA-08** | **Qualidade de Engenharia:** build TypeScript (`tsc --noEmit`) sem erros, suíte Vitest (unitários + integração + segurança) 100% aprovada, arquitetura sem dependências circulares e documentação alinhada ao código implementado. | Execução verificada de build, linter e suíte completa de testes. |
