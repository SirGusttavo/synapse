# 13 — Operational Workspace UI & Local API Boundary

## 1. Visão Geral

Na Etapa 3, o SYNAPSE evoluiu de uma plataforma exclusivamente orientada a CLI para um **Autonomous AI Workspace operacional** servido localmente via `synapse ui` (`http://127.0.0.1:<porta>`).

A separação arquitetural é estrita:

```text
Browser SPA (src/modules/workspace-ui/)
        │  HTTP JSON + SSE (EventSource)
        │  Cookie HttpOnly + Header X-Synapse-CSRF
        ▼
Local API Boundary (src/modules/local-api/)  [bind estrito em 127.0.0.1]
        │  Validação Zod .strict() + Redaction
        ▼
SynapseRuntime (src/runtime/runtime.ts)
        │  ProjectRegistry · WorkEngine · MemoryStore · ContextBridge
        │  ApprovalCenter · CommandAnalyzer · ProviderManager · CredentialVault
        ▼
SQLite Local (Migrations 001–007) + OS Credential Vault
```

A interface gráfica **nunca acessa SQLite diretamente**, nunca executa comandos de sistema por fora do runtime e não introduz dependências pesadas (Electron, Tauri ou bundlers).

---

## 2. Como Iniciar e Acessar

```powershell
# Compilar o projeto
npm run build

# Iniciar o Operational Workspace na porta padrão 3777 (127.0.0.1)
node dist/cli/main.js ui

# Opções úteis:
node dist/cli/main.js ui --port 4789 --no-open
node dist/cli/main.js ui --workspace "C:\caminho\do\workspace" --config ".synapse/config.jsonc"
```

Ao iniciar, o servidor:
1. Faz bind exclusivo em `127.0.0.1` (nunca `0.0.0.0`);
2. Gera tokens criptográficos de sessão (`sessionToken`) e CSRF (`csrfToken`) efêmeros por processo;
3. Emite cookie `synapse_session` com `HttpOnly; SameSite=Strict; Path=/` ao carregar `/`;
4. Injeta `<meta name="synapse-csrf" ...>` no shell HTML para mutações autenticadas do SPA.

---

## 3. Áreas de Navegação da Interface (`src/modules/workspace-ui/`)

A interface adota o sistema visual definido na Etapa 1 (`docs/design/visual-reference-analysis.md`): **Obsidian Graphite (Dark Mode)** como padrão e **Warm Editorial (Light Mode)** alternável, com papéis semânticos consistentes (Índigo para orquestração, Esmeralda para conclusão/saúde, Âmbar para governança/aprovação, Vermelho para bloqueio/risco e Ciano para infraestrutura/metadados).

| Área | Rota Hash | Funcionalidades Principais |
| :--- | :--- | :--- |
| **Overview** | `#overview` | KPIs reais (projetos ativos, works ativos/concluídos/bloqueados, tarefas pendentes, aprovações pendentes, provedores online), alertas operacionais, works recentes, saúde de provedores e tela de *onboarding* quando há 0 projetos. |
| **Projects** | `#projects` | Busca, cadastro de projetos locais com verificação canônica de diretório (`VERIFIED`/`INVALID`), isolamento de políticas, contadores de works/memórias e ações `Activate`, `Deactivate` e `Archive`. |
| **Workspace** | `#workspace` | Visão **Lista** e **Kanban Board** (5 colunas: Draft/Planning, Ready, Running/Paused, Blocked/Failed, Completed), filtro por status/projeto, criação de work com planejamento determinístico imediato e ações de ciclo de vida (`Plan`, `Run`, `Resume`, `Pause`). |
| **Task Planner** | `#planner` | Layout *Dual-Ledger*: **Grafo DAG SVG interativo** (nós clicáveis coloridos por status com setas topológicas), **Task Execution Ledger**, **Task Inspector** lateral (detalhes, resultado, erros, `Approve`/`Deny`/`Reconcile`), **Context Inspector** (`estimatedChars/maxChars`, seções incluídas/truncadas, `selectionReasons` com pontuação, `excludedItems` e prévia redigida), **Consolidated Report** e **Work Events**. |
| **Memory Center** | `#memory` | Seletor de projeto, busca textual, filtro pelas 8 categorias (`PROJECT_OVERVIEW` a `USER_INSTRUCTIONS`), exibição de origem (`OBSERVED`, `INFERRED`, `USER_PROVIDED`) e `sourceRef`, cadastro explícito, invalidação lógica e exportação em **Markdown** e **JSON**. |
| **Activity & Audit** | `#activity` | **Approval Center** (fila persistente de aprovações pendentes com `Approve` / `Deny` sem autoaprovação) + feed unificado e filtrável de eventos de trabalho e auditoria redigidos. |
| **Providers** | `#providers` | Cadastro/remoção de provedores locais (`Ollama`, `OpenAI-compatible`) e `Gemini`, badge `LOCAL`/`CLOUD`, `Test Connection` com latência real, `Inspect Models` com capacidades verificadas (`toolCalling`, `streaming`, `structuredOutput`, `verified`) e definição de provedor/modelo padrão. |
| **Settings & Vault** | `#settings` | Status do **OS Credential Vault** (`PROTECTED` vs `UNAVAILABLE (FAIL-CLOSED)`), cadastro write-only e remoção de credenciais (apenas metadados visíveis — **nunca segredos**), diagnóstico de runtime/SQLite/SSE e exibição redigida das fronteiras de segurança. |
| **Global Command Center** | `Ctrl+K` / `Cmd+K` | Modal global conectado a `/api/commands/analyze` e `/api/commands/commit`: responde consultas de status embasadas sem criar works ou apresenta propostas de `WorkPlan` com nível de risco e aprovação explícita antes de criar o trabalho no `WorkEngine`. |

---

## 4. Contrato da Local API (`src/modules/local-api/`)

### 4.1. Endpoints REST e SSE

- **Observabilidade SSE:** `GET /api/events/stream` — retransmite em tempo real `execution:progress`, `work:event`, `project:updated`, `memory:updated`, `provider:updated`, `approval:updated` e `audit:recorded` com sanitização defensiva.
- **Overview & Settings:** `GET /api/overview`, `GET /api/settings`.
- **Projetos:** `GET /api/projects`, `POST /api/projects`, `GET /api/projects/:id`, `PATCH /api/projects/:id`, `POST /api/projects/:id/(activate|deactivate|archive)`.
- **Trabalhos & Context Inspector:** `GET /api/works`, `POST /api/works`, `GET /api/works/:id`, `GET /api/works/:id/context`, `POST /api/works/:id/(plan|run|pause|resume|cancel)`, `POST /api/works/:id/tasks/:taskId/(approve|deny|reconcile)`.
- **Memórias:** `GET /api/memories`, `POST /api/memories`, `PATCH /api/memories/:id`, `POST /api/memories/:id/invalidate`, `GET /api/memories/export?projectId=...&format=(markdown|json)`.
- **Aprovações & Atividade:** `GET /api/approvals`, `POST /api/approvals/:id/decide`, `GET /api/activity`.
- **Provedores & Vault:** `GET /api/providers`, `POST /api/providers`, `DELETE /api/providers/:id`, `POST /api/providers/:id/test`, `GET /api/providers/:id/models`, `POST /api/providers/:id/default`, `GET /api/vault/status`, `GET /api/vault/credentials`, `POST /api/vault/credentials`, `DELETE /api/vault/credentials/:key`.
- **Command Analyzer:** `POST /api/commands/analyze`, `POST /api/commands/commit`.

### 4.2. Modelo de Segurança da Local API

1. **Loopback exclusivo:** `server.listen(port, "127.0.0.1")` + verificação estrita do header `Host` (`127.0.0.1:<port>` ou `localhost:<port>`) bloqueando ataques de *DNS rebinding* (`403`).
2. **Proteção Cross-Origin e CSRF:** verificação do header `Origin` + cookie `HttpOnly; SameSite=Strict` + header obrigatório `X-Synapse-CSRF` em toda requisição mutável (`POST`/`PATCH`/`DELETE`), ou `Authorization: Bearer <sessionToken>` para clientes programáticos.
3. **CSP estrita no frontend:** `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` — zero `onclick` inline, todos os manipuladores via `addEventListener` e todo conteúdo dinâmico escapado com `esc()`.
4. **Limites e redaction:** limite de 256 KB por payload JSON (`413`), validação Zod `.strict()` em todos os endpoints mutáveis e `redactText()` sobre respostas de erro (nunca retorna stack traces ou segredos).
5. **Execução não-bloqueante de aprovações:** `POST /api/works/:id/run` e `/resume` executam com `interactiveApproval: false` por padrão na Web UI, direcionando operações `HUMAN_APPROVAL` para a fila persistente do `ApprovalCenter` em vez de bloquear `stdin`.
