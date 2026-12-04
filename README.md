# SYNAPSE

**Universal AI Agent Execution & Orchestration Platform**

> *A IA pensa, planeja e decide. O SYNAPSE controla, executa, registra e devolve resultados.*

---

## Status do Projeto

- **Fase 0 (Discovery e Arquitetura):** Concluída, aprovada e publicada no GitHub ([08 — Decisões Arquiteturais](docs/08-decisoes-pendentes.md)).
- **Fase 1 (Core & Auditoria de Segurança):** Concluída, auditada e publicada no GitHub.
- **Fase 2 (WorkspaceLock, File Manager, Git Manager & Auditoria Complementar):** Concluída, auditada e publicada no GitHub.
- **Fase 3 (Agent Gateway & Google Gemini Interactions API):** Concluída e auditada localmente.
- **Etapa 1 (Estabilização Estrutural, Desacoplamento do Kernel e Preparação para Evolução):** Concluída localmente — grafo acíclico (`src/kernel/` vs `src/runtime/` + `src/modules/git-validators/`), SQLite endurecido (`busy_timeout` + índices de sessão), `PolicyEngine` extensível com `.synapse/policy.jsonc`, `Redactor` ampliado (PEM + JWT), `IAgentProvider` agnóstico com `ProviderMetadata`/`provider_state`, preservação de `ExecutionResult.data`, análise visual e blueprint da Etapa 2.
- **Etapa 2 (Work Management & Context Architecture):** Concluída localmente e validada com projetos sintéticos isolados — `ProjectRegistry`, `WorkRepository` (transações `BEGIN IMMEDIATE` + CAS otimista + máquinas de estado fechadas), `Planner` determinístico offline com validação Zod/DAG, `MemoryStore` isolado por projeto (8 categorias + origem + redaction + invalidação), `ContextBridge` (seleção por relevância/prioridade/recência + orçamento rastreável), `WorkEngine` com execução isolada por projeto (`ProjectExecutionScopeFactory`), `WorkRecoveryService` (reconciliação sem reexecução cega de efeitos colaterais) e CLI `synapse project` / `synapse work`. *(Integração com projeto externo real THE CUBE permanece pendente por ausência de acesso ao repositório nesta etapa.)*
- **Etapa 3 (Operational Workspace & Local Intelligence):** Concluída localmente — Operational Workspace Web UI (`synapse ui`, 8 áreas de navegação + Command Center `Ctrl+K` + Grafo DAG SVG + Context Inspector + Kanban + Dark/Light Mode sem dependências pesadas), Local API segura em `127.0.0.1` (Host/Origin + cookie `HttpOnly; SameSite=Strict` + `X-Synapse-CSRF` + SSE em tempo real), provedores locais (`OllamaProvider` + `OpenAICompatibleProvider` + `ProviderManager` sem fallback pago), **OS Credential Vault** nativo *fail-closed* (Windows Credential Manager DPAPI via `advapi32.dll`/STDIN), `CommandAnalyzer` NL→WorkPlan com aprovação explícita, `ApprovalCenter` persistente (Migration `007`, prevenção de autoaprovação), CLI `synapse memory` (`list|search|show|add|update|invalidate|export`) e testes E2E em navegador Chromium real via CDP.
- **Etapa 4 (Autonomous Operations & Knowledge Intelligence):** Concluída localmente — `SynapseDaemon` single-instance com leases multi-processo em SQLite (`ProcessLeaseManager`), `PersistentScheduler` (`ONCE|INTERVAL|DAILY|WEEKLY|EVENT`, missed-run policies, retries/backoff, encaminhando todo trabalho ao `WorkEngine`), governança de autonomia (`OBSERVE|PREPARE|EXECUTE`) + `ResourceManager` (`allowPaidProviders: false` por padrão), `ResearchEngine` extensível (`RSS`, `ATOM`, `OFFICIAL_DOCS`, `TECH_BLOG`, `GITHUB_REPO`, `YOUTUBE_CHANNEL`, `YOUTUBE_PLAYLIST`, `URL`, `USER_DOCUMENT`) com honestidade estrita de `ContentAccessMode` (sem bypass de DRM/paywall/CAPTCHA), `KnowledgePipeline` incremental com deduplicação SHA-256, versionamento e busca full-text nativa **SQLite FTS5** (`knowledge_fts`, Migrations `008`–`011`), `LearningIntelligenceEngine` com trilhas fundamentadas, rubricas e revisões adaptativas baseadas em evidência, `DailyBriefingService` (Markdown/HTML) + `NotificationCenter`, **Autonomous Knowledge Radar** validado com fontes reais da internet e expansão completa da Workspace UI (12 áreas organizadas em 3 grupos) e CLI (`daemon`, `schedule`, `radar`, `briefing`).
- **Etapa 5 (Local Intelligence, Multimodal Understanding & Computer Use):** Concluída localmente — `ProviderRouter` orientado por perfis (`ModelTaskProfile`, streaming NDJSON/SSE + cancelamento, telemetria real em `model_telemetry` e bloqueio estrito `allowPaidProviders = false`), `LlmAssistedPlanStrategy` e `LlmAssistedCommandAnalysisStrategy` com validação Zod/DAG e guardrails não contornáveis, **Audiovisual Intelligence** (`AudioEnvironmentInspector`, `LocalWhisperTranscriptionProvider` para `whisper.cpp`/`faster-whisper`/`openai-whisper` + FFmpeg sem downloads silenciosos e `AudiovisualPipeline` com timestamps reais), **Semantic Knowledge & Hybrid Search** (`SqliteSemanticSearchAdapter` sobre `knowledge_embeddings` + `HybridKnowledgeSearch` combinando FTS5 + vetores locais com `matchReasons` + `ContextBridge.buildContextWithKnowledge`), **Computer Use Gateway** (`CdpBrowserDriver` nativo em Chromium/Edge sem Playwright, `WindowsDesktopAdapter`, `DomainPolicyGuard` pós-redirect, `PromptInjectionGuard`, verificação pós-ação e kill switch), **Windows Startup** opt-in sem elevação (`schtasks.exe` + fallback por usuário `HKCU\Run` + `runControlledBootRecovery`), `GoalManager`, `AutonomousDiagnosticsService`, **Autonomous Knowledge Experience** ponta a ponta, CLI (`media`, `semantic`, `browser`, `diagnostics`, `daemon install-startup|uninstall-startup|startup-status`), Migrations `012`–`015` e 4 novas telas na Workspace UI (`Intelligence Center`, `Audio & Video Studio`, `Computer Use`, `System & Goals` + Hybrid Explorer).
- **Repositório oficial:** `https://github.com/SirGusttavo/synapse.git`

## O que está implementado (Fases 1–3 + Etapas 1–5)

- **Kernel Puro & Composition Root Acíclico** (`src/kernel/`, `src/runtime/`):
  - `src/kernel/` concentra exclusivamente tipos de domínio (incluindo `work-types.ts`), hierarquia de erros, `SynapseEventBus`, contratos compartilhados (`ResolvedWorkspacePath`, `WorkspacePathInspector`) e `SYNAPSE_VERSION` (`0.3.0`), sem qualquer dependência de módulos concretos;
  - `src/runtime/` encapsula o *composition root* (`SynapseRuntime`) e a fábrica de escopos isolados por projeto (`ProjectExecutionScopeFactory`), mantendo 0 ciclos de arquivo e 0 ciclos de módulo.
- **Configuração JSON/JSONC validada com Zod** (`src/config/`) com suporte a `.synapse/config.jsonc` e carregamento isolado de `.env` local (`D-02`, `D-03`).
- **Persistência local com `node:sqlite`, `busy_timeout` e Proteção de DACLs NTFS** (`src/storage/`):
  - Migrations centralizadas em `src/storage/migrations/index.ts` (`001` inicial, `002` sessões/passos/tool calls, `003` índices de sessão, `004` `projects`, `005` `work_items`/`work_tasks`/`work_task_attempts`/`work_events`, `006` `memory_entries`, `007` provedores/vault/aprovações, `008` leases/daemon/autonomia/recursos/agendamentos, `009` pesquisa/conhecimento + tabela virtual FTS5 `knowledge_fts`, `010` objetivos/planos/exercícios/progresso/revisões de aprendizado, `011` briefings diários/notificações), `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`, `PRAGMA synchronous = NORMAL` em modo WAL, detecção explícita de `SQLITE_BUSY` em `StorageError` e filtro `AuditQueryFilter.sessionId` (`synapse audit --session <id>`);
  - No Windows (`win32`), aplica DACLs NTFS estritas via `icacls.exe` (`shell: false`), removendo ACEs herdadas (`/inheritance:r`) e concedendo `(OI)(CI)F` exclusivamente à conta proprietária, `NT AUTHORITY\SYSTEM` (`*S-1-5-18`) e `BUILTIN\Administrators` (`*S-1-5-32-544`) sobre `.synapse/` e os arquivos `synapse.db`, `-wal`, `-shm` e `-journal` (mantendo `0o700`/`0o600` para ambientes POSIX).
- **Gerenciamento de Projetos, Trabalhos, Memória e Contexto (Etapa 2):**
  - `ProjectRegistry` (`src/modules/project-registry/`): cadastro, validação de diretório canônico, rejeição de symlinks/UNC, leitura *fail-closed* de `.synapse/policy.jsonc`, arquivamento e isolamento estrito entre projetos;
  - `WorkRepository` & `WorkEngine` (`src/storage/repositories/work-repository.ts`, `src/modules/work-engine/`): ciclo `CREATE -> PLAN -> VALIDATE -> READY -> EXECUTE -> VERIFY -> COMPLETE` + `PAUSE`/`RESUME`/`BLOCK`/`FAIL`/`CANCEL`, máquinas de estado fechadas, CAS otimista (`version`), histórico de tentativas, eventos idempotentes, relatórios consolidados (`WorkReport`) e execução reutilizando `AgentLoop -> ToolCallDispatcher -> TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine` por projeto;
  - `Planner` (`src/modules/planner/`): contrato agnóstico `IPlanStrategy`, estratégia determinística offline (`DeterministicPlanStrategy`), validação estrita Zod + detecção de ciclos DAG e bloqueio por padrão de estratégias de rede;
  - `MemoryStore` (`src/modules/memory-store/`): 8 categorias estruturadas por projeto, distinção `OBSERVED` / `INFERRED` / `USER_PROVIDED`, redaction obrigatória antes da persistência, invalidação lógica e exportação Markdown;
  - `ContextBridge` (`src/modules/context-bridge/`): seleção por relevância/prioridade/recência, orçamento estrito `maxChars`, exclusão de fontes sensíveis, redaction defensiva e rastreabilidade de seções truncadas;
  - `WorkRecoveryService` (`src/modules/work-engine/recovery.ts`): recuperação pós-queda sem reexecução automática de tarefas com efeitos colaterais ou tool calls `INDETERMINATE`, com reconciliação humana explícita (`reconcileTask`).
- **Security Baseline Extensível, `.synapse/policy.jsonc` & Revalidação Pré-Mutação** (`src/modules/security/`):
  - `Redactor` centralizado mascarando blocos PEM de chaves privadas (inclusive truncados), JWTs avulsos, Bearer tokens, chaves de API, credenciais em URLs e atribuições `key=value` sem falsos positivos;
  - `EnvSanitizer` bloqueando propagação de segredos aos processos filhos (por chave e por padrão de valor, incluindo PEM, JWT e `GEMINI_API_KEY`);
  - `WorkspaceGuard` impedindo escape do workspace (traversal, junctions NTFS, reparse points, hardlinks `nlink > 1`, UNC) e acesso a arquivos sensíveis (`.env`, chaves privadas, `.synapse/synapse.db*`) ou mutação direta de `.git/`;
  - `CommandAnalyzer` com análise estrutural de comandos, quebras de linha, subexpressões, flags e ofuscação;
  - `PolicyEngine` modularizado com `OperationPolicyRegistry` (classificadores plugáveis `shell`, `file`, `git` + extensibilidade para futuras categorias), suporte a `.synapse/policy.jsonc` validado com Zod `.strict()` (*fail-closed* em caso de erro; precedência *most-restrictive wins* entre política global e do projeto; impossível enfraquecer `DENIED` ou tetos do kernel), snapshot congelado (`deepFreeze`), `inputDigest` SHA-256 de uso único e `revalidateAuthorized`.
- **Concorrência Controlada (`WorkspaceLock`)** (`src/modules/task-manager/workspace-lock.ts`):
  - Trava Reader-Writer (RWLock) justa em ordem FIFO por caminho canônico do workspace no mesmo processo Node.js (leituras simultâneas permitidas; mutações de arquivo, Git e shell estritamente exclusivas).
- **File Manager Tipado (7 ferramentas sem `shell.exec`)** (`src/modules/file-manager/`):
  - `file.list`, `file.read`, `file.create`, `file.edit`, `file.search`, `file.move`, `file.delete` com gravação atômica, detecção de binários, bloqueio de hardlinks externos e confinamento ao workspace.
- **Validadores Git Independentes & Git Manager Tipado (13 ferramentas)** (`src/modules/git-validators/`, `src/modules/git-manager/`):
  - `src/modules/git-validators/` isola validadores puros (`assertSafeGitRef`, `assertSafeCloneUrl`, `detectDangerousLocalConfigEntries`, `assertSafeGitPathsWithInspector`) dependendo exclusivamente de `src/kernel/`;
  - `git.status`, `git.diff`, `git.log`, `git.branch`, `git.tag`, `git.init`, `git.clone`, `git.checkout`, `git.add`, `git.commit`, `git.pull`, `git.push`, `git.merge` com `shell: false` e diretório de hooks vazio por usuário com ACLs restritivas fora do workspace.
- **Agent Gateway Agnóstico de Provedor & Google Gemini Interactions API (`D-01`)** (`src/modules/agent-gateway/`):
  - Contrato `IAgentProvider` desacoplado de detalhes da Interactions API, com `ProviderMetadata` (`locality`, `costClass`, `capabilities` com `maxContextTokens: number | null`) e envelope opaco `provider_state` para estado criptográfico específico de provedor;
  - `GeminiProvider` encapsula internamente o modo stateless (`store: false`, sem `previous_interaction_id`) sobre `@google/genai` e traduz `thought` $\leftrightarrow$ `provider_state` byte-a-byte sem regex redaction, mantendo `gemini-3.8-flash` como modelo padrão configurável;
  - `ToolSchemaConverter` convertendo as 21 ferramentas Zod para schemas JSON compatíveis e mapeamento reversível (`file.read` $\leftrightarrow$ `file__read`) com detecção de colisão;
  - `ExecutionEngine` + `ToolCallDispatcher` preservam `ExecutionResult.data` validado, sanitizado (`redactValue`) e limitado por `maxToolResultChars` até o `AgentLoop`, mantendo deduplicação persistente por SHA-256 (`args_digest`), proteção contra reexecução de `IN_PROGRESS`/`INDETERMINATE` e tetos de sessão (`maxIterations`, `maxToolCalls`, `maxSessionTokens`).
- **Operational Workspace UI, Local API & Inteligência Local (Etapa 3):**
  - **Workspace UI (`synapse ui`, `src/modules/workspace-ui/`):** SPA local modular com zero novas dependências (Obsidian Graphite Dark Mode + Warm Editorial Light Mode), 8 áreas (`Overview`, `Projects`, `Workspace` Lista+Kanban, `Task Planner` com grafo DAG SVG + Dual-Ledger + Context Inspector, `Memory Center`, `Activity & Audit` + Approval Center, `Providers`, `Settings & Vault`) e **Global Command Center (`Ctrl+K`)**;
  - **Local API & SSE (`src/modules/local-api/`):** bind exclusivo em `127.0.0.1`, validação de `Host`/`Origin`, autenticação via cookie `HttpOnly; SameSite=Strict` + `X-Synapse-CSRF` (ou `Bearer`), CSP `script-src 'self'`, validação Zod `.strict()`, redaction de erros e streaming SSE em `/api/events/stream`;
  - **Provedores Locais & OS Credential Vault:** `OllamaProvider` (inspeção real de capacidades via `/api/show`), `OpenAICompatibleProvider`, `ProviderManager` (Migration `007`, sem fallback pago) e `CredentialVault` nativo no Windows Credential Manager via `advapi32.dll`/STDIN (*fail-closed* sem plaintext em outras plataformas);
  - **Governança & CLI de Memória:** `CommandAnalyzer` (consultas embasadas sem efeito colateral + propostas de `WorkPlan` com aprovação explícita), `ApprovalCenter` persistente (bloqueio de autoaprovação) e subcomandos `synapse memory` (`list`, `search`, `show`, `add`, `update`, `invalidate`, `export`).
- **Operações Autônomas, Inteligência de Conhecimento & Aprendizado (Etapa 4):**
  - **Background Runtime & Scheduler (`src/modules/autonomy/`):** `ProcessLeaseManager` multi-processo em SQLite, `SynapseDaemon` single-instance com recuperação pós-queda e heartbeat (`synapse daemon run|start|stop|status|logs`), `PersistentScheduler` (`ONCE`, `INTERVAL`, `DAILY`, `WEEKLY`, `EVENT`, missed-run policies, chaves de idempotência, retries/backoff, encaminhando execuções ao `WorkEngine`), `AutonomyPolicyEngine` (`OBSERVE`, `PREPARE`, `EXECUTE`) e `ResourceManager` (tetos de concorrência, janela horária, bytes baixados, tokens diários e `allowPaidProviders: false` por padrão);
  - **Research Engine & YouTube Monitor (`src/modules/research-engine/`):** registro extensível de conectores (`RSS`, `ATOM`, `OFFICIAL_DOCS`, `TECH_BLOG`, `GITHUB_REPO`, `YOUTUBE_CHANNEL`, `YOUTUBE_PLAYLIST`, `URL`, `USER_DOCUMENT`), monitoramento de canais/playlists YouTube via Atom feeds oficiais e legendas disponíveis, com registro explícito e honesto de `ContentAccessMode` (`TRANSCRIPT_ANALYZED`, `METADATA_ONLY`, `DOCUMENT_TEXT`, `AUDIOVISUAL_PROCESSED`, `INACCESSIBLE`) e proibição estrita de bypass de DRM/paywall/CAPTCHA;
  - **Knowledge Pipeline & SQLite FTS5 (`src/modules/knowledge-pipeline/`):** ingestão incremental com deduplicação por hash SHA-256, versionamento (`knowledge_versions`), separação `sourceFacts` vs `modelInterpretations` validada por Zod, relações entre conceitos (`knowledge_relations`), busca full-text nativa **SQLite FTS5** (`knowledge_fts` com BM25) e gancho de extensão `ISemanticSearchAdapter`;
  - **Learning Intelligence (`src/modules/learning-intelligence/`):** `LearningGoal`, `StudyPlan` progressivo vinculado apenas a itens reais da Knowledge Library (com disclaimer explícito de estimativa de horas), geração e avaliação de exercícios com rubricas, progresso baseado em evidência (`CompetencyStatus`) e revisões adaptativas (`AdaptiveLearning`) registradas quando score `< 70`;
  - **Daily Briefing, Notification Center & Knowledge Radar (`src/modules/briefing/`, `src/modules/knowledge-radar/`):** geração de `SYNAPSE — DAILY BRIEFING` com fontes verificáveis, comparativo de períodos e exportação Markdown/HTML, `NotificationCenter` priorizado (`externalOptIn: false`), orquestrador **Autonomous Knowledge Radar** e novas views na Workspace UI (`Autonomy & Ops`, `Research & Knowledge`, `Learning Center`, `Daily Briefing`).
- **Auditoria e Logging Estruturado** (`src/modules/audit/`): Pino (JSON com redaction em `stderr`) + trilha append-only em SQLite.
- **CLI desacoplada** (`src/cli/`) consumindo a fachada `SynapseRuntime` (`src/runtime/runtime.ts`).

---

## Importante: Google AI Pro vs. Gemini API (Free Tier e Paid Tier)

Ao configurar a credencial `GEMINI_API_KEY` no arquivo `.env` local, observe a distinção entre os modelos comerciais do Google:

1. **Google AI Pro (assinatura de consumidor):** plano voltado ao uso direto nos aplicativos web do Gemini e Google Workspace. **Não concede créditos ilimitados de API** nem cobre chamadas feitas via SDK `@google/genai`.
2. **Gemini API Free Tier (Google AI Studio):** camada gratuita para desenvolvimento e testes, sujeita a limites estritos de taxa (RPM, TPM e RPD) e aos termos do nível gratuito do Google AI Studio.
3. **Gemini API Paid Tier (Pay-as-you-go / Cloud Billing):** camada vinculada a uma conta de faturamento no Google Cloud, cobrada por volume de tokens de entrada, saída e raciocínio (*thought tokens*), com limites de taxa superiores e garantias corporativas de privacidade de dados.

> **Controle de custos no SYNAPSE:** Como o SYNAPSE opera em modo stateless (`store: false`) para manter soberania local sobre o histórico no SQLite, as etapas ativas da conversa são reenviadas a cada turno. Para proteger o operador contra custos inesperados:
> - O `ContextManager` aplica truncamento inteligente por orçamento de caracteres (`maxContextChars`), descartando ciclos antigos completos sem quebrar pares `thought` + `function_call` + `function_result`;
> - O `AgentLoop` impõe limites por sessão (`maxIterations`, `maxToolCalls`, `maxSessionTokens`, `maxToolResultChars`). Nota técnica: `maxSessionTokens` opera como um *circuit-breaker* operacional (combinando estimativa pré-requisição conservadora de tokens de entrada $\lceil \text{chars}/4 \rceil$ e contabilização pós-turno reportada pela API), e não como teto financeiro absoluto sobre os tokens de saída/raciocínio gerados pelo modelo remoto na última requisição;
> - O `GeminiProvider` desativa o loop interno de retries do SDK (`retries: { strategy: "none" }`) e o `AgentGateway` não repete automaticamente requisições abortadas por timeout local (`retryOnTimeout: false`), evitando multiplicação silenciosa de cobranças;
> - A suíte padrão `npm test` **nunca executa chamadas reais pagas automaticamente** (testes reais na API exigem opt-in explícito via `SYNAPSE_LIVE_GEMINI_TESTS=1`).

---

## Uso Rápido (Workspace UI + CLI)

Pré-requisitos: Node.js `>= 22.13.0` (validado em `v26.13.0`), Git e PowerShell no Windows.

```powershell
# Instalar dependências e compilar
npm install
npm run build

# Iniciar o Operational Workspace UI localmente (127.0.0.1:3777)
node dist/cli/main.js ui
node dist/cli/main.js ui --port 4789 --no-open

# Verificar status do ambiente, shell, Agent Gateway e as 21 ferramentas
node dist/cli/main.js status

# Gerenciar projetos, trabalhos e memória persistente via CLI
node dist/cli/main.js project list
node dist/cli/main.js work list
node dist/cli/main.js memory list --project <id-ou-nome>
node dist/cli/main.js memory export --project <id-ou-nome> --format markdown

# Operações autônomas: Daemon, Scheduler, Knowledge Radar e Daily Briefing
node dist/cli/main.js daemon status
node dist/cli/main.js daemon startup-status
node dist/cli/main.js daemon run --interval-ms 15000
node dist/cli/main.js schedule list
node dist/cli/main.js radar run
node dist/cli/main.js briefing generate --format markdown

# Etapa 5: Inteligência Multimodal, Busca Híbrida, Computer Use e Diagnóstico
node dist/cli/main.js media env
node dist/cli/main.js semantic status
node dist/cli/main.js semantic search "SQLite FTS5" --mode HYBRID
node dist/cli/main.js browser status
node dist/cli/main.js diagnostics

# Executar ciclo agêntico com Google Gemini (requer GEMINI_API_KEY no .env ou ambiente)
node dist/cli/main.js agent run "Liste os arquivos do projeto e resuma o README.md"
node dist/cli/main.js agent run "Verifique o git status" --model gemini-3.8-flash --max-steps 5
node dist/cli/main.js agent sessions

# Operações tipadas de arquivos (sem shell.exec)
node dist/cli/main.js file list
node dist/cli/main.js file read README.md --start-line 1 --end-line 15
node dist/cli/main.js file search "WorkspaceLock" -p src

# Operações tipadas de Git (com shell: false e contenção de hooks)
node dist/cli/main.js git status
node dist/cli/main.js git log -n 5
node dist/cli/main.js git diff

# Executar comando PowerShell autorizado pela allowlist (AUTO)
node dist/cli/main.js exec "Write-Output 'SYNAPSE operacional'"

# Consultar trilha de auditoria persistida no SQLite
node dist/cli/main.js audit
```

### Scripts de Verificação

```powershell
npm run typecheck   # TypeScript strict (src + tests)
npm run lint        # Biome check
npm test            # Vitest (100% offline por padrão; mocks determinísticos + testes reais de OS/Git)
npm run verify      # typecheck + lint + test
npm run build       # Compilação para dist/

# Opt-in explícito para teste de integração real com a API do Google Gemini:
$env:SYNAPSE_LIVE_GEMINI_TESTS="1"; npm test
```

---

## Índice da Documentação

| Documento | Conteúdo |
| :--- | :--- |
| [01 — Visão do Produto](docs/01-visao-produto.md) | Problema, proposta de valor, princípios, objetivos, escopo do MVP e não-objetivos |
| [02 — Requisitos Funcionais e Não Funcionais](docs/02-requisitos.md) | Catálogo estruturado de requisitos funcionais (RF) e não funcionais (RNF) |
| [03 — Arquitetura Proposta](docs/03-arquitetura.md) | Arquitetura modular, diagrama de componentes, fluxo agente-executor e estrutura de diretórios |
| [04 — Stack Tecnológica](docs/04-stack-tecnologica.md) | Baseline do ambiente local, avaliação de dependências, licenças e taxonomia de integrações de IA |
| [05 — Segurança e Matriz de Permissões](docs/05-seguranca-permissoes.md) | Defesa em profundidade, matriz de permissões, proteção de credenciais, auditoria e isolamento |
| [06 — Riscos e Limitações](docs/06-riscos-limitacoes.md) | Riscos técnicos, operacionais, de segurança, de custos e limitações conhecidas |
| [07 — Roadmap Técnico e Critérios do MVP](docs/07-roadmap-mvp.md) | Plano em fases (0 a 5), estratégia de segurança incremental e critérios objetivos de aceitação |
| [08 — Decisões Arquiteturais](docs/08-decisoes-pendentes.md) | Registro das decisões aprovadas (D-01 a D-07) |
| [09 — Preparação Arquitetural da Etapa 2](docs/09-preparacao-etapa-2.md) | Blueprint técnico e contratos de fronteira para a Etapa 2 |
| [10 — Gerenciamento de Projetos e Trabalhos](docs/10-work-management.md) | `ProjectRegistry`, `WorkRepository`, `Planner`, `WorkEngine`, CLI, guia para projetos externos e limites |
| [11 — Arquitetura de Memória e Contexto](docs/11-context-architecture.md) | `MemoryStore` (8 categorias, origem, redaction, invalidação) e `ContextBridge` (seleção e orçamento) |
| [12 — Ciclo de Vida, Concorrência e Recuperação](docs/12-work-lifecycle.md) | Máquinas de estado fechadas, CAS, idempotência e reconciliação pós-queda |
| [13 — Operational Workspace UI & Local API](docs/13-workspace-ui-and-local-api.md) | Arquitetura da interface local (`synapse ui`), 12 áreas em 3 grupos, DAG/Context Inspector, segurança `127.0.0.1` e SSE |
| [14 — Provedores Locais, OS Vault, Command Analyzer & Memory CLI](docs/14-local-providers-vault-and-command-analyzer.md) | Ollama, OpenAI-compatible, Windows Credential Manager *fail-closed*, NL→WorkPlan, Approval Center e `synapse memory` |
| [15 — Autonomy Daemon, Scheduler & Governance](docs/15-autonomy-daemon-and-scheduler.md) | `SynapseDaemon`, `ProcessLeaseManager`, `PersistentScheduler`, `AutonomyPolicyEngine`, `ResourceManager` e CLI `daemon`/`schedule` |
| [16 — Research Engine, Knowledge FTS5, Learning & Daily Briefing](docs/16-research-knowledge-learning-and-briefing.md) | Conectores de pesquisa/YouTube, pipeline FTS5, trilhas adaptativas baseadas em evidência, Daily Briefing, Radar e limitações honestas |
| [17 — Local AI Intelligence, Audiovisual Studio & Semantic Hybrid Search](docs/17-local-ai-audiovisual-and-semantic-search.md) | `ProviderRouter`, LLMs locais no Planner/CommandAnalyzer, Whisper local/FFmpeg, embeddings em SQLite e busca híbrida FTS5+vetorial |
| [18 — Computer Use Gateway, Windows Startup & Autonomous Diagnostics](docs/18-computer-use-windows-startup-and-diagnostics.md) | Browser Agent nativo via CDP, proteção contra prompt injection, Windows Startup opt-in sem elevação, Goal Manager e Diagnóstico Autônomo |
| [Análise Visual de Referências](docs/design/visual-reference-analysis.md) | Análise individual e comparativa das 9 referências visuais e diretrizes de design do workspace |
| [ADRs (`docs/adr/`)](docs/adr/ADR-001-kernel-runtime-separation.md) | Registros de decisão arquitetural (`ADR-001` a `ADR-015`) |

---

**SYNAPSE — From Intelligence to Action.**
