<p align="center">
  <img src="assets/diagrams/hero-synapse.svg" alt="Synapse — Autonomous AI Workspace e Plataforma de Execução Governada" width="100%" />
</p>

<p align="center">
  <a href="#visão-geral">Visão Geral</a> ·
  <a href="#arquitetura-conceitual">Arquitetura</a> ·
  <a href="#demonstrações-da-workspace-ui">Demonstrações</a> ·
  <a href="#modelo-de-segurança-e-governança">Segurança</a> ·
  <a href="#documentação-pública">Documentação</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#propriedade-intelectual">Propriedade Intelectual</a>
</p>

> **A IA pensa, planeja e decide. O Synapse controla, executa, audita e devolve resultados.**

---

## Visão Geral

O **Synapse** é um **Autonomous AI Workspace** projetado como plano de execução, governança, persistência e coordenação multiagente. Em vez de permitir que modelos de linguagem executem comandos ou edições diretamente sobre o sistema operacional, o Synapse impõe uma camada determinística de políticas, aprovações humanas, confinamento de workspace, controle de orçamento e auditoria *append-only*.

> **Repositório Público (Vitrine Oficial):** Este repositório apresenta a arquitetura conceitual, documentação pública, demonstrações visuais e o roadmap do Synapse. O código-fonte proprietário do motor de execução é mantido em repositório privado independente (`synapse-core`).

---

## Arquitetura Conceitual

<p align="center">
  <img src="assets/diagrams/architecture-synapse.svg" alt="Arquitetura em Camadas do Synapse" width="100%" />
</p>

```mermaid
flowchart LR
  U["Objetivo do Usuário<br/>(UI / CLI / MCP)"] --> P["Planejamento & Contexto<br/>(WorkOrder · DAG · RAG)"]
  P --> AI["Plano Unificado de IA<br/>(ModelRouter · Budget Guard)"]
  AI --> G["Governança Server-Side<br/>(PolicyEngine · Fail-Closed)"]
  G -->|HIGH / CRITICAL| H["Aprovação Humana<br/>(Nonce + Digest SHA-256)"]
  G -->|Autorizado| R["Governed Agent Runtime<br/>(WorkspaceGuard · Locks)"]
  H -->|Aprovado| R
  R --> A["Persistência & Auditoria<br/>(SQLite WAL · Redactor · Review)"]
  A --> O["Entrega Verificada<br/>(SSE em Tempo Real)"]
```

### Pilares Arquiteturais

| Pilar | Responsabilidade |
| :--- | :--- |
| **Execução de IA Agnóstica** | Roteamento multi-provedor com postura *local-first* (`allowPaidProviders: false` por padrão), fallback controlado, contabilidade de tokens/custos e histórico de desempenho de modelos. |
| **Orquestração Multiagente** | Coordenação de agentes especializados por grafo de dependências (DAG), contexto compartilhado, revisão independente e recuperação determinística após interrupções. |
| **Governança Fail-Closed** | Identidade resolvida no servidor, registro tipado de capacidades, confinamento de workspace, aprovação exclusivamente humana para operações `HIGH`/`CRITICAL` e trilha de auditoria *append-only*. |
| **Persistência Local-First** | Armazenamento transacional em SQLite (modo WAL + busca textual), isolamento por projeto e proteção de credenciais no cofre do sistema operacional. |

---

## Demonstrações da Workspace UI

Capturas reais do ambiente de demonstração local (`127.0.0.1`), utilizando projetos sintéticos isolados:

### Visão Geral Operacional & Global Command Center

<p align="center">
  <img src="assets/screenshots/workspace-overview.png" alt="Workspace UI — Overview operacional com aprovações humanas pendentes, saúde de provedores locais e stream SSE" width="100%" />
</p>

<p align="center">
  <img src="assets/screenshots/command-center.png" alt="Global Command Center — Interpretação de intenção e proposta de WorkPlan com aprovação explícita" width="100%" />
</p>

### Task Planner (DAG), Autonomy Center & Intelligence Center

<p align="center">
  <img src="assets/screenshots/task-planner-dag.png" alt="Task Planner — Grafo DAG de dependências e ledger de execução auditável" width="100%" />
</p>

<p align="center">
  <img src="assets/screenshots/autonomy-center.png" alt="Autonomy Center — Controle do daemon local, modo OBSERVE e guarda de orçamento" width="100%" />
</p>

<p align="center">
  <img src="assets/screenshots/intelligence-center.png" alt="Intelligence Center — Matriz de roteamento de modelos sob política Local-Only (allowPaidProviders=false)" width="100%" />
</p>

---

## Modelo de Segurança e Governança

- **Postura *Fail-Closed* e *Default-Deny*:** nenhuma ação executa sem regra explícita e verificação server-side de identidade e escopo.
- **Aprovação Exclusivamente Humana:** operações `HIGH` e `CRITICAL` exigem aprovação de principal `HUMAN` vinculada por hash SHA-256 dos parâmetros e *nonce* de uso único.
- **Proteção Financeira *Local-First*:** `allowPaidProviders: false` por padrão, evitando chamadas externas pagas sem autorização e orçamento explícitos.
- **Isolamento e Redação:** API local restrita a `127.0.0.1`, proteção contra *path traversal* e *prompt injection*, cofre de credenciais no SO e redação automática de segredos antes de logs e persistência.

---

## Documentação Pública

- [Visão Geral do Produto](docs/overview.md)
- [Arquitetura Conceitual](docs/architecture.md)
- [Visão de Segurança e Governança](docs/security-overview.md)
- [Integrações e Ecossistema (MCP, Provedores e Obsidian)](docs/integrations.md)
- [Roadmap Público](docs/roadmap.md)
- [Política de Segurança (`SECURITY.md`)](SECURITY.md)

---

## Roadmap

- **Concluído no Core Privado:** Fundação de execução governada, WorkOrders/DAG, Workspace UI + Local API (`127.0.0.1`), infraestrutura multi-provedor e multiagente, validação contínua, Model Intelligence e arquitetura unificada de execução (Stage 8.1).
- **Em Evolução:** Decomposição dinâmica avançada de objetivos complexos, empacotamento distribuível e adaptadores finos de integração via MCP.

---

## Propriedade Intelectual

Copyright © 2026 Gustavo Morais (`SirGusttavo`). **Todos os direitos reservados.**

A publicação desta documentação, diagramas e demonstrações no GitHub tem finalidade exclusivamente informativa e de portfólio, **não concedendo licença** para cópia, modificação, redistribuição ou exploração comercial do software Synapse ou de seu núcleo proprietário (`synapse-core`). Consulte [NOTICE](NOTICE) para detalhes.
