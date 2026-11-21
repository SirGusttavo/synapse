# SYNAPSE

**Universal AI Agent Execution & Orchestration Platform**

> *A IA pensa, planeja e decide. O SYNAPSE controla, executa, registra e devolve resultados.*

---

## Status do Projeto

- **Fase 0 (Discovery e Arquitetura):** Concluída, aprovada e publicada no GitHub ([08 — Decisões Arquiteturais](docs/08-decisoes-pendentes.md)).
- **Fase 1 (Core & Auditoria de Segurança):** Concluída, auditada e publicada no GitHub.
- **Fase 2 (WorkspaceLock, File Manager, Git Manager & Auditoria Complementar):** Concluída, auditada e publicada no GitHub.
- **Fase 3 (Agent Gateway & Google Gemini Interactions API):** Concluída localmente — aguardando revisão para avançar à Fase 4.
- **Repositório oficial:** `https://github.com/SirGusttavo/synapse.git`

## O que está implementado (Fases 1, 2 e 3)

- **Configuração JSON/JSONC validada com Zod** (`src/config/`) com suporte a `.synapse/config.jsonc` e carregamento isolado de `.env` local (`D-02`, `D-03`).
- **Persistência local com `node:sqlite` e Proteção de DACLs NTFS** (`src/storage/`):
  - Migrations versionadas (`tasks`, `audit_events`, `agent_sessions`, `agent_steps`, `agent_tool_calls`);
  - No Windows (`win32`), aplica DACLs NTFS estritas via `icacls.exe` (`shell: false`), removendo ACEs herdadas (`/inheritance:r`) e concedendo `(OI)(CI)F` exclusivamente à conta proprietária, `NT AUTHORITY\SYSTEM` (`*S-1-5-18`) e `BUILTIN\Administrators` (`*S-1-5-32-544`) sobre `.synapse/` e os arquivos `synapse.db`, `-wal`, `-shm` e `-journal` (mantendo `0o700`/`0o600` para ambientes POSIX).
- **Security Baseline & Revalidação Pré-Mutação** (`src/modules/security/`):
  - `Redactor` centralizado para mascarar tokens/chaves/senhas em textos e objetos;
  - `EnvSanitizer` bloqueando propagação de segredos aos processos filhos (por chave e por padrão de valor, incluindo `GEMINI_API_KEY`);
  - `WorkspaceGuard` impedindo escape do workspace (traversal, junctions NTFS, reparse points, hardlinks `nlink > 1`, UNC) e acesso a arquivos sensíveis (`.env`, chaves privadas, `.synapse/synapse.db*`) ou mutação direta de `.git/`;
  - `CommandAnalyzer` com análise estrutural de comandos, quebras de linha, subexpressões, flags e ofuscação;
  - `PolicyEngine` (*default-deny*, `D-06` com `file.delete` em `HUMAN_APPROVAL`, snapshot imutável congelado, `inputDigest` SHA-256 de uso único e `revalidateAuthorized` imediatamente antes de operações mutáveis).
- **Concorrência Controlada (`WorkspaceLock`)** (`src/modules/task-manager/workspace-lock.ts`):
  - Trava Reader-Writer (RWLock) justa em ordem FIFO por caminho canônico do workspace no mesmo processo Node.js (leituras simultâneas permitidas; mutações de arquivo, Git e shell estritamente exclusivas).
- **File Manager Tipado (7 ferramentas sem `shell.exec`)** (`src/modules/file-manager/`):
  - `file.list`, `file.read`, `file.create`, `file.edit`, `file.search`, `file.move`, `file.delete` com gravação atômica, detecção de binários, bloqueio de hardlinks externos e confinamento ao workspace.
- **Git Manager Tipado (13 ferramentas com `shell: false` e contenção de hooks/configs)** (`src/modules/git-manager/`):
  - `git.status`, `git.diff`, `git.log`, `git.branch`, `git.tag`, `git.init`, `git.clone`, `git.checkout`, `git.add`, `git.commit`, `git.pull`, `git.push`, `git.merge`;
  - `GitPreflight` com defesa contra *option injection*, bloqueio de configurações locais maliciosas (`filter.*`, `core.sshCommand`, `credential.helper` local, `url.*.insteadOf`), bloqueio de stage/commit de arquivos sensíveis e diretório externo vazio controlado pelo SYNAPSE para `core.hooksPath`.
- **Agent Gateway & Google Gemini Interactions API (`D-01`)** (`src/modules/agent-gateway/`):
  - `GeminiProvider` sobre o SDK oficial `@google/genai` utilizando a **Interactions API (`ai.interactions.create`)** em **modo stateless (`store: false`, sem `previous_interaction_id`)**;
  - Modelo padrão configurável **`gemini-3.8-flash`** (via `.synapse/config.jsonc`, `SYNAPSE_AGENT_MODEL` ou `--model`);
  - `ToolSchemaConverter` convertendo as 21 ferramentas Zod para schemas JSON compatíveis com o Gemini (`io: "input"`) e mapeamento explícito reversível (`file.read` $\leftrightarrow$ `file__read`) com detecção de colisão;
  - `ContextManager` preservando integralmente etapas `user_input`, `thought` (incluindo `signature` criptográfica opaca intocada pelo `Redactor`), `function_call`, `function_result` e `model_output`, com truncamento inteligente atômico por ciclo completo de *function calling*, reconciliação de ciclos interrompidos e omissão total de `thought`/`signature` na CLI e nos logs;
  - `ToolCallDispatcher` e `AgentLoop` garantindo execução sequencial obrigatória via `TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine`, deduplicação persistente em `agent_tool_calls` vinculada ao digest **SHA-256 (`args_digest`)** dos argumentos originais validados e canonicalizados em memória antes da redaction (sem persistir argumentos sensíveis em texto puro), bloqueio contra reexecução automática de chamadas interrompidas (`IN_PROGRESS`/`INDETERMINATE`) e tetos rigorosos (`maxIterations`, `maxToolCalls`, `maxSessionTokens`).
- **Auditoria e Logging Estruturado** (`src/modules/audit/`): Pino (JSON com redaction em `stderr`) + trilha append-only em SQLite.
- **CLI desacoplada** (`src/cli/`) consumindo a fachada `SynapseRuntime` (`src/core/runtime.ts`).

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

## Uso Rápido (Fases 1, 2 e 3)

Pré-requisitos: Node.js `>= 22.13.0` (validado em `v26.13.0`), Git e PowerShell no Windows.

```powershell
# Instalar dependências e compilar
npm install
npm run build

# Verificar status do ambiente, shell, Agent Gateway (gemini-3.8-flash) e as 21 ferramentas
node dist/cli/main.js status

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

---

**SYNAPSE — From Intelligence to Action.**
