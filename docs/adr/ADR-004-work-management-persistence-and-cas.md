# ADR-004 — Persistência Unificada no SQLite (`004`–`006`), Transações `BEGIN IMMEDIATE` e Controle Otimista (CAS)

- **Status:** Aceito e implementado (Etapa 2)
- **Data:** 2026-11-22
- **Contexto:** A Etapa 2 exige persistir projetos, trabalhos, planos, tarefas, dependências, tentativas, eventos de auditoria de trabalho e memórias de projeto sem criar um segundo banco independente e sem depender unicamente de `PRAGMA busy_timeout` para coordenação concorrente.

## Decisão

1. **Banco SQLite único com migrations ordenadas `004`–`006`:**
   - `004-projects.ts` cria `projects` antes de `work_items` e `memory_entries` para garantir integridade referencial (`PRAGMA foreign_keys = ON`).
   - `005-work-management.ts` cria `work_items`, `work_tasks`, `work_task_attempts` e `work_events` (todas `STRICT`).
   - `006-memory-store.ts` cria `memory_entries` com FK obrigatória para `projects(id)` (`ON DELETE CASCADE`) e opcional para `work_items(id)` (`ON DELETE SET NULL`).
   - Nota de ajuste em relação ao blueprint inicial (`docs/09-preparacao-etapa-2.md`): a tabela `work_management` (`005`) foi posicionada antes de `memory_entries` (`006`) para que `memory_entries.work_id` referencie `work_items(id)` com foreign key real no SQLite.
2. **Controle de concorrência via `BEGIN IMMEDIATE` + CAS (`version` + `status`):**
   - `work_items` e `work_tasks` possuem coluna inteira `version` incrementada atomicamente a cada transição (`WHERE id = ? AND status = ? AND version = ?`).
   - Atualizações concorrentes com estado ou versão obsoletos falham deterministicamente com `WorkError` (`details.conflict = true`), impedindo sobrescritas silenciosas.
3. **Máquinas de estado fechadas e idempotência persistente:**
   - `work-state-machine.ts` impõe tabelas explícitas de transições válidas (`COMPLETED` e `CANCELLED` terminais; `FAILED -> COMPLETED` proibido).
   - `work_task_attempts.idempotency_key` (`UNIQUE`) e `work_events.idempotency_key` (`UNIQUE` + `INSERT OR IGNORE`) evitam duplicação de tentativas ou eventos em retentativas e recuperações.

## Consequências

- **Positivas:** Consistência transacional, integridade referencial nativa, trilha auditável sem duplicações e proteção contra condições de corrida sem adicionar dependências externas.
- **Trade-offs:** Consumidores que mantêm snapshots em memória precisam recarregar o registro após conflito CAS.
