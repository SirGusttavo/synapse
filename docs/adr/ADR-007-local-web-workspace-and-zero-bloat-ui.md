# ADR-007 — Operational Workspace Web Local com Zero Bloat de Dependências

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Etapa 3 — Operational Workspace & Local Intelligence

## Contexto

O SYNAPSE precisava evoluir de uma ferramenta exclusivamente de CLI para um *Operational Workspace* visual capaz de gerenciar projetos, trabalhos (Lista e Kanban), planejamento em grafo DAG, Context Inspector, Memory Center, Approval Center, Provedores Locais, OS Credential Vault e Command Center (`Ctrl+K`), respeitando a diretriz de não introduzir dependências pesadas (Electron, Tauri, frameworks pesados ou bancos paralelos).

## Decisão

Implementar a interface gráfica como um **SPA modular local em HTML/CSS/ES Modules nativos** (`src/modules/workspace-ui/`) servido diretamente pelo `LocalApiServer` sobre `node:http` nativo, acionado pelo comando `synapse ui`.

1. **Zero novas dependências de produção:** nenhum pacote adicional no `package.json`, tempo de inicialização em milissegundos e funcionamento 100% offline.
2. **Desacoplamento estrito:** `workspace-ui` consome apenas os endpoints REST/SSE do `local-api`, que por sua vez delega exclusivamente ao `SynapseRuntime`. Nenhum módulo de domínio ou o `kernel` importa `workspace-ui` ou `local-api`.
3. **Conformidade visual e CSP:** estilos baseados nos tokens semânticos definidos em `docs/design/visual-reference-analysis.md` (Dark Mode Obsidian Graphite + Light Mode Warm Editorial), SVG nativo para o grafo DAG e zero scripts ou handlers inline (`script-src 'self'`).

## Consequências

- **Positivas:** instalação leve, build rápido (`tsc` puro), auditabilidade total do frontend, zero risco de vulnerabilidades em cadeias de build frontend, e validação E2E direta em Chromium real via CDP.
- **Limitações conhecidas:** ausência de empacotamento desktop nativo (tray icon/atalhos globais do SO fora do navegador) — decisão intencional que poderá ser revisitada na Fase 5 sem alterar a Local API.
