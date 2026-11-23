# 12 — Ciclo de Vida de Trabalhos, Concorrência e Recuperação

> **Status:** Implementado e validado com testes de máquina de estados, conflito CAS e reinicialização em SQLite em disco (Etapa 2).

---

## 1. Máquina de Estados do `WorkItem`

Implementada em `src/storage/repositories/work-state-machine.ts` e imposta transacionalmente via Compare-And-Set (`WHERE id = ? AND status = ? AND version = ?`) no `SqliteWorkRepository`.

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> PLANNING: planWork()
    DRAFT --> CANCELLED: cancelWork()
    PLANNING --> READY: Plano valido salvo
    PLANNING --> BLOCKED: Todas as tarefas impossiveis
    PLANNING --> FAILED: Erro de planejamento / crash sem tarefas
    PLANNING --> CANCELLED: cancelWork()
    READY --> RUNNING: runWork()
    READY --> PAUSED: pauseWork()
    READY --> BLOCKED: Bloqueio explicito
    READY --> CANCELLED: cancelWork()
    RUNNING --> PAUSED: pauseWork() / limite de lote / erro retryable / crash read-only
    RUNNING --> BLOCKED: Aprovacao pendente / crash com efeito colateral
    RUNNING --> COMPLETED: Todas tarefas concluidas/puladas + relatorio
    RUNNING --> FAILED: Erro nao recuperavel / dependencias falhas
    RUNNING --> CANCELLED: cancelWork()
    PAUSED --> READY: Preparar retomada
    PAUSED --> RUNNING: runWork() / resumeWork()
    PAUSED --> BLOCKED: Bloqueio
    PAUSED --> CANCELLED: cancelWork()
    BLOCKED --> READY: Aprovacao ou reconciliacao humana
    BLOCKED --> PAUSED: pauseWork()
    BLOCKED --> FAILED: Falha definitiva
    BLOCKED --> CANCELLED: cancelWork()
    FAILED --> READY: Retentativa controlada (retryFailedTasks)
    FAILED --> CANCELLED: cancelWork()
    COMPLETED --> [*]
    CANCELLED --> [*]
```

### Invariantes do `WorkItem`
- `COMPLETED` e `CANCELLED` são estritamente terminais (`[]`). Um trabalho concluído nunca volta diretamente para execução.
- Toda atualização verifica `expectedStatus` e `expectedVersion`, rejeitando escritas concorrentes obsoletas com `WorkError` (`details.conflict = true`).

---

## 2. Máquina de Estados da `WorkTask`

```mermaid
stateDiagram-v2
    [*] --> PENDING: Possui dependencias obrigatorias
    [*] --> READY: Sem dependencias pendentes
    PENDING --> READY: Todas dependencias COMPLETED/SKIPPED
    PENDING --> SKIPPED: Reconciliacao / skip
    PENDING --> CANCELLED: Trabalho cancelado
    READY --> RUNNING: startTaskAttempt()
    READY --> WAITING_APPROVAL: Tarefa exige aprovacao humana
    READY --> FAILED: Pre-validacao impossivel no ambiente
    READY --> SKIPPED: Skip explicito
    READY --> CANCELLED: Trabalho cancelado
    WAITING_APPROVAL --> READY: approveTask() / reconcile(retry)
    WAITING_APPROVAL --> RUNNING: Aprovacao interativa imediata
    WAITING_APPROVAL --> FAILED: denyTask() / reconcile(fail)
    WAITING_APPROVAL --> SKIPPED: reconcile(skip)
    WAITING_APPROVAL --> CANCELLED: cancelWork() / reconcile(cancel)
    RUNNING --> COMPLETED: Sucesso verificado
    RUNNING --> FAILED: Falha de execucao ou provedor
    RUNNING --> READY: Recuperacao segura (somente leitura)
    RUNNING --> WAITING_APPROVAL: Interrupcao com efeito colateral incerto
    RUNNING --> CANCELLED: Cancelamento
    FAILED --> READY: retryFailedTasks / reconcile(retry)
    FAILED --> SKIPPED: reconcile(skip)
    FAILED --> CANCELLED: cancelWork()
    COMPLETED --> [*]
    SKIPPED --> [*]
    CANCELLED --> [*]
```

### Invariantes da `WorkTask`
- `COMPLETED` só pode ser alcançado a partir de `RUNNING`.
- `FAILED` **nunca** pode transicionar diretamente para `COMPLETED`.
- Uma tarefa não pode ir para `READY` ou `RUNNING` enquanto qualquer dependência obrigatória não estiver em `COMPLETED` ou `SKIPPED`.
- Ao concluir (`COMPLETED`) ou pular (`SKIPPED`) uma tarefa, o `SqliteWorkRepository` promove atomicamente todas as tarefas `PENDING` cujas dependências passaram a estar satisfeitas.

---

## 3. Fluxo de Recuperação e Reconciliação Após Queda

> **Regra de segurança crítica:** *Nunca confundir recuperação de estado com repetição automática de operações.*

```mermaid
sequenceDiagram
    participant Op as Operador / CLI
    participant WE as WorkEngine
    participant REC as WorkRecoveryService
    participant DB as SqliteWorkRepository + SessionRepo

    Op->>WE: resumeWork(workId)
    WE->>REC: recoverWork(workId)
    REC->>DB: Buscar tentativas RUNNING abertas
    REC->>DB: Marcar agent_tool_calls IN_PROGRESS -> INDETERMINATE
    REC->>DB: Fechar work_task_attempts -> INTERRUPTED

    alt Tarefa RUNNING sem efeitos colaterais e sem tool calls INDETERMINATE
        REC->>DB: Transicionar tarefa RUNNING -> READY (preservando historico)
        REC->>DB: Registrar evento TASK_INTERRUPTED (idempotente)
        REC->>DB: Transicionar trabalho RUNNING -> PAUSED
        WE->>WE: Continuar execucao via runWork() sem reexecutar tarefas COMPLETED
    else Tarefa RUNNING com hasSideEffects=true OU tool calls INDETERMINATE
        REC->>DB: Transicionar tarefa RUNNING -> WAITING_APPROVAL (reconciliationRequired=true)
        REC->>DB: Transicionar trabalho RUNNING -> BLOCKED
        REC-->>WE: requiresHumanIntervention = true
        WE-->>Op: Retornar trabalho BLOCKED (0 reexecucoes automaticas)
        Op->>WE: reconcileTask(workId, taskId, decision: retry|skip|fail|cancel)
        WE->>DB: Aplicar decisao + evento TASK_RECONCILED + desbloquear trabalho
    end
```

---

## 4. Histórico de Tentativas e Idempotência

- **`work_task_attempts`:** registra cada tentativa numerada (`attempt_number = 1, 2, ...`), provedor, sessão vinculada, status (`RUNNING`, `COMPLETED`, `FAILED`, `INTERRUPTED`, `CANCELLED`), resultado/erro e `idempotency_key` (`UNIQUE`). Reenviar o mesmo `idempotency_key` devolve a tentativa existente sem duplicação.
- **`work_events`:** grava cada evento do ciclo de vida (`WORK_CREATED`, `PLANNING_STARTED`, `PLAN_APPROVED`, `TASK_STARTED`, `APPROVAL_REQUESTED`, `APPROVAL_GRANTED`, `APPROVAL_DENIED`, `TASK_COMPLETED`, `TASK_INTERRUPTED`, `TASK_RECONCILED`, `WORK_RESUMED`, `WORK_BLOCKED`, `WORK_COMPLETED`, etc.) com `INSERT OR IGNORE` por `idempotency_key`, garantindo que reexecuções ou recuperações repetidas não dupliquem eventos.
- **Preservação em falhas de provedor:** quando um provedor falha ou fica indisponível, o `AgentLoopTaskExecutor` retorna `status: "failed"` (`code: "PROVIDER_UNAVAILABLE"`, `retryable: true`), preservando o histórico, pausando o trabalho (`PAUSED`) e permitindo retomada posterior com `resumeWork(workId, { retryFailedTasks: true })` sem jamais recorrer a APIs pagas.
