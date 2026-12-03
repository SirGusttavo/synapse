# 14 — Local AI Providers, OS Credential Vault, Command Analyzer & Memory CLI

## 1. Provedores Locais de IA (`src/modules/agent-gateway/`)

O SYNAPSE suporta execução de modelos locais sobre o mesmo contrato agnóstico `IAgentProvider`, garantindo **zero fallback silencioso para APIs pagas**.

### 1.1. Adaptadores Implementados

- **`OllamaProvider`** (`src/modules/agent-gateway/providers/ollama.provider.ts`):
  - Conecta-se por padrão a `http://127.0.0.1:11434`;
  - `checkHealth()` consulta `GET /api/tags` medindo latência real e contagem de modelos;
  - `listModels()` consulta `/api/tags` e inspeciona cada modelo via `POST /api/show` para detectar capacidades reais (ex.: `tools` no array `capabilities` ou template do modelo), marcando `verified: true` apenas quando comprovado pelo servidor;
  - `generateInteraction()` usa `POST /api/chat` (`stream: false`) traduzindo declarações de ferramentas (`ProviderToolDeclaration`) e retornando `toolCalls` e contabilização real de tokens (`prompt_eval_count`, `eval_count`).
- **`OpenAICompatibleProvider`** (`src/modules/agent-gateway/providers/openai-compatible.provider.ts`):
  - Compatível com servidores locais como LM Studio, vLLM, llama.cpp e LocalAI;
  - Consulta `GET /v1/models` e executa `POST /v1/chat/completions` com suporte a *function calling* (`tools` / `tool_calls`), timeout configurável, `AbortSignal` e resolução sob demanda de `Bearer` token via `CredentialVault`.
- **Proteção de Endpoints (`local-http.ts`)**:
  - Por padrão, `validateProviderBaseUrl()` exige endereço de *loopback* (`127.0.0.1`, `localhost`, `::1`). Endpoints remotos exigem opt-in explícito (`allowRemote: true`).
  - Mensagens de erro passam por `redactText()` antes de subir para a camada de aplicação.

### 1.2. `ProviderManager` & Persistência (`provider_configs`)

Gerencia a tabela `provider_configs` (Migration `007-stage3-workspace.ts`) armazenando exclusivamente configurações não-secretas (`id`, `type`, `displayName`, `baseUrl`, `defaultModel`, `timeoutMs`, `enabled`, `isDefault`, `credentialRef`, `lastHealth`). Ao salvar ou atualizar um provedor habilitado, o adaptador é sincronizado no `AgentGateway`. Se um provedor estiver offline ou falhar, o `WorkEngine` interrompe a tarefa com erro rastreável (`PROVIDER_UNAVAILABLE`) sem redirecionar para `gemini`.

---

## 2. OS Credential Vault (`src/modules/security/credential-vault.ts`)

O cofre de credenciais implementa armazenamento protegido nativo do sistema operacional com política estritamente **fail-closed**:

- **Windows (`WindowsCredentialManagerBackend`):**
  - Interage com o **Windows Credential Manager** (protegido por DPAPI do usuário autenticado) via Win32 `advapi32.dll` (`CredWriteW`, `CredReadW`, `CredDeleteW`) em ponte PowerShell controlada;
  - Segredos são enviados **exclusivamente via STDIN** (nunca em argumentos de linha de comando, variáveis de ambiente ou arquivos temporários);
  - Alvos persistidos recebem namespace `SYNAPSE:<key>`.
- **Outras plataformas / ausência de cofre (`UnavailableCredentialBackend`):**
  - Em plataformas sem backend nativo implementado (ou quando o runtime seguro não está disponível), `getStatus()` reporta `available: false` e qualquer escrita lança `VaultError` (**nunca** faz fallback para arquivo texto, JSON, SQLite em claro ou criptografia caseira).
- **Tabela de metadados (`credential_registry`):**
  - Registra apenas `key`, `providerId`, `label`, `backend`, `createdAt`, `updatedAt`. O valor secreto jamais toca o SQLite, logs Pino, auditoria ou respostas da Local API.

---

## 3. Command Analyzer (`src/modules/command-analyzer/`)

Responsável por traduzir solicitações em linguagem natural em decisões governadas antes de qualquer execução:

1. **Classificação e resolução determinística (`DeterministicCommandAnalysisStrategy`):**
   - Resolve o projeto alvo pelo nome/caminho mencionado ou escopo selecionado;
   - Classifica a intenção (`QUERY_STATUS`, `ANALYZE_PROJECT`, `CREATE_WORK`, `MODIFY_WORKSPACE`, `MANAGE_MEMORY`, `MANAGE_PROVIDER`, `UNKNOWN`), escopo (`informational`, `read-only`, `mutating`, `destructive`), nível de risco (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) e informações faltantes (`missingInformation`).
2. **Consultas de status sem efeitos colaterais:**
   - Perguntas como `"Qual o status do projeto?"` retornam `proposedAction: "ANSWER_ONLY"` com `queryResponse` embasado exclusivamente em dados reais do `ProjectRegistry`, `WorkEngine` e `MemoryStore`, **sem criar trabalhos**.
3. **Proposta de plano com aprovação explícita (`commitProposal`):**
   - Comandos acionáveis geram um `WorkPlan` validado (schema Zod + DAG acíclico) mantido como proposta transitória em memória;
   - `commitProposal(analysisId, { approved: true })` exige confirmação explícita (`approved: true`) antes de criar o trabalho no `WorkEngine`;
   - **Nunca executa ferramentas diretamente** — toda execução passa obrigatoriamente pelo `WorkEngine` e pela governança de políticas/aprovações.

---

## 4. Approval Center (`src/modules/work-engine/approval-center.ts`)

Gerencia a fila persistente `work_approvals` (Migration `007`):
- Conecta-se reativamente ao `SynapseEventBus`: quando uma tarefa transiciona para `WAITING_APPROVAL` (`APPROVAL_REQUESTED`), um registro `PENDING` é criado com operação, recursos afetados, impacto esperado e solicitante;
- **Prevenção de autoaprovação:** `decide()` bloqueia decisões em que `decidedBy` coincide com `requestedBy` ou utiliza identidades automatizadas (`system`, `agent`, `work-engine`, `ui-operator`);
- A decisão (`APPROVED` ou `DENIED`) propaga-se ao `WorkEngine` (`approveTask` / `denyTask`), retornando automaticamente o trabalho `BLOCKED` para `READY` quando não restam tarefas pendentes de aprovação.

---

## 5. CLI de Gerenciamento de Memória (`synapse memory`)

Implementado em `src/cli/commands/memory-commands.ts` com suporte a `--json` e isolamento estrito por projeto:

```powershell
# Listar e buscar memórias de um projeto
node dist/cli/main.js memory list --project <id-ou-nome> [--category TECHNICAL_DECISIONS] [--include-invalidated]
node dist/cli/main.js memory search "<termo>" --project <id-ou-nome>
node dist/cli/main.js memory show <memoryId> --project <id-ou-nome>

# Criar, atualizar e invalidar memórias explícitas (com redaction obrigatória)
node dist/cli/main.js memory add --project <id-ou-nome> --category USER_INSTRUCTIONS --title "..." --content "..." --source "cli:operator"
node dist/cli/main.js memory update <memoryId> --project <id-ou-nome> --content "..."
node dist/cli/main.js memory invalidate <memoryId> --project <id-ou-nome> --reason "Substituída pela ADR-009"

# Exportar resumo estruturado em Markdown ou JSON
node dist/cli/main.js memory export --project <id-ou-nome> --format markdown
node dist/cli/main.js memory export --project <id-ou-nome> --format json
```
