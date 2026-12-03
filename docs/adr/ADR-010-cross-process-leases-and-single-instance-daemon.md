# ADR-010 — Leases Persistentes em SQLite e Daemon Single-Instance

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Etapa 4 — Autonomous Operations & Knowledge Intelligence

## Contexto

O `WorkspaceLock` (RWLock intra-processo da Fase 2) serializa operações dentro de um único processo Node.js, mas não impede que duas instâncias distintas do processo `synapse daemon` ou execuções CLI concorrentes disparem o mesmo agendamento simultaneamente sobre a mesma base SQLite.

## Decisão

1. Introduzir a tabela `process_leases` (Migration `008`) e o `ProcessLeaseManager` utilizando transações `BEGIN IMMEDIATE` em SQLite WAL para aquisição atômica de leases entre processos (`"synapse:daemon"` e `"schedule:<id>"`).
2. Combinar TTL com renovação periódica (*heartbeat*) e detecção de PID local morto para evitar travamentos permanentes após crash.
3. Combinar leases com `schedule_runs.idempotency_key` (`UNIQUE`) para garantir proteção dupla contra execuções duplicadas.
4. Manter integração com inicialização automática do Windows estritamente *opt-in* (nunca instalar serviços silenciosamente).

## Consequências

- **Positivas:** zero infraestrutura externa (sem Redis/lock server), resistência a crash/restart comprovada em testes e bloqueio determinístico de múltiplas instâncias concorrentes do daemon (`DaemonError`).
- **Limitações conhecidas:** `isPidAlive` valida processos no mesmo host; em cenários hipotéticos de compartilhamento de SQLite em rede (não recomendado), a expiração depende do TTL da lease.
