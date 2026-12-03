# 15 — Background Daemon, Persistent Scheduler & Autonomy Governance

## 1. Arquitetura de Operação Contínua

Na Etapa 4, o SYNAPSE introduz operação autônoma contínua sem criar uma segunda arquitetura de execução:

```text
SynapseDaemon (single-instance lease "synapse:daemon")
   ├── Startup Recovery -> WorkEngine.resumeWork() (reutiliza WorkRecoveryService)
   ├── PersistentScheduler (SQLite schedules + schedule_runs + idempotency_key)
   │      ├── ProcessLeaseManager ("schedule:<id>", cross-process BEGIN IMMEDIATE)
   │      ├── AutonomyGovernance (OBSERVE / PREPARE / EXECUTE)
   │      ├── ResourceManager (concorrência, janela horária, bytes, tokens, zero fallback pago)
   │      └── Dispatcher:
   │             ├── KNOWLEDGE_RADAR -> AutonomousKnowledgeRadar
   │             ├── DAILY_BRIEFING  -> DailyBriefingService
   │             ├── LEARNING_REVIEW -> LearningIntelligenceEngine
   │             └── WORK_PLAN       -> WorkEngine -> AgentLoop -> PolicyEngine -> ApprovalCenter
   └── Logs sanitizados em .synapse/daemon.log
```

**Invariante fundamental:** o `PersistentScheduler` **nunca executa ferramentas diretamente**. Todo trabalho agendado do tipo `WORK_PLAN` é criado, planejado e (em modo `EXECUTE`) despachado exclusivamente pelo `WorkEngine` existente sob `PolicyEngine`, `WorkspaceGuard` e `ApprovalCenter`.

---

## 2. Background Daemon (`src/modules/autonomy/daemon.ts`)

### Comandos CLI (`src/cli/commands/daemon-commands.ts`)

| Comando | Comportamento Real |
| :--- | :--- |
| `synapse daemon run [--mode OBSERVE\|PREPARE\|EXECUTE] [--once]` | Executa o daemon em primeiro plano, adquire a lease única `"synapse:daemon"`, recupera trabalhos interrompidos (`RUNNING`), dispara o loop do `PersistentScheduler` e encerra graciosamente em `SIGINT`/`SIGTERM` liberando a lease. |
| `synapse daemon start [--mode ...]` | Verifica se já existe instância viva; se não houver, inicia `synapse daemon run` em processo filho desacoplado (`detached: true`, `windowsHide: true`). |
| `synapse daemon stop` | Envia `SIGTERM` ao PID ativo registrado em `daemon_state`. |
| `synapse daemon status [--json]` | Reporta estado real (`RUNNING`, `PAUSED`, `STOPPED`), PID vivo, lease ativa, modo de autonomia, consumo de recursos e o comando opcional de inicialização do Windows (*opt-in*). |
| `synapse daemon logs [-n 50]` | Exibe as últimas linhas sanitizadas de `.synapse/daemon.log`. |

> **Inicialização automática no Windows:** o SYNAPSE **nunca instala serviços ou tarefas agendadas silenciosamente**. `DaemonProcessController.buildOptInWindowsStartupCommand()` apenas exibe o comando `schtasks` para execução manual mediante consentimento explícito do operador.

### Instância Única e Leases Entre Processos (`ProcessLeaseManager`)

A tabela `process_leases` (Migration `008`) coordena múltiplos processos OS compartilhando o mesmo `synapse.db` via transações `BEGIN IMMEDIATE`:
- Apenas uma instância pode deter a lease `"synapse:daemon"` por vez (tentativas concorrentes lançam `DaemonError`);
- Cada execução agendada adquire uma lease própria `"schedule:<id>"` com renovação durante retries;
- Leases pertencentes a PIDs mortos no mesmo host são recuperadas de forma segura na próxima aquisição.

---

## 3. Persistent Scheduler (`src/modules/autonomy/scheduler.ts`)

Suporta:
- **Tipos:** `ONCE`, `INTERVAL`, `DAILY`, `WEEKLY`, `EVENT`;
- **Estados:** `ACTIVE`, `PAUSED`, `DISABLED`, `COMPLETED`;
- **Horários perdidos (`missedRunPolicy`):** quando o computador esteve desligado e o horário agendado ficou no passado além da janela de tolerância (5 min):
  - `SKIP`: ignora a ocorrência perdida e avança `nextRunAt` para o futuro;
  - `RUN_ONCE`: executa exatamente **uma única vez** (nunca reexecuta todo o backlog histórico);
  - `RUN_IF_RELEVANT`: executa uma vez se o atraso estiver dentro da janela de relevância (padrão 12h), caso contrário ignora;
  - `REQUIRE_APPROVAL`: registra `WAITING_APPROVAL` aguardando confirmação humana.
- **Durabilidade e Idempotência:** `schedule_runs.idempotency_key` (`UNIQUE`) impede execuções duplicadas do mesmo slot agendado mesmo sob reinicializações ou corridas entre processos; suporta retentativas com backoff exponencial, timeout (`AbortController`) e cancelamento (`cancelRun`).

---

## 4. Autonomy Governance & Resource Manager

### Modos de Autonomia (`AutonomyGovernance`)
- **`OBSERVE` (padrão):** pesquisa de fontes, leitura autorizada, extração de conhecimento, trilhas internas e relatórios; bloqueia mutações de workspace (`PolicyDeniedError`).
- **`PREPARE`:** cria planos, estudos e propostas, exigindo aprovação humana antes de efeitos colaterais.
- **`EXECUTE`:** delega execução ao `WorkEngine`, sempre subordinado ao `PolicyEngine`, `WorkspaceGuard`, `WorkspaceLock` e `ApprovalCenter`.

### Controle de Recursos (`ResourceManager`)
Monitora e aplica limites persistidos em `resource_limits` + telemetria em `resource_usage_log`:
- `maxConcurrentJobs`, `maxJobDurationMs`, `maxRetries`, `maxDownloadBytes`, `maxDailyTokens`;
- Janela horária local (`allowedStartHour`..`allowedEndHour`, incluindo janelas noturnas);
- `allowPaidProviders` (`false` por padrão — bloqueia provedores pagos/cloud com `ResourceLimitError`, garantindo **zero fallback silencioso para APIs pagas**);
- `autoPauseOnLimit` pausando novas execuções automaticamente quando o orçamento diário é atingido.
