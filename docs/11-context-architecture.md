# 11 — Arquitetura de Memória e Contexto (`MemoryStore` e `ContextBridge`)

> **Status:** Implementado e testado (Etapa 2) sobre SQLite local sem banco vetorial, RAG complexo ou nuvem.

---

## 1. Princípios de Design

1. **Local, explícito e auditável:** toda memória reside na tabela `memory_entries` (Migration `006`) no SQLite local, com exportação em Markdown estruturado (`exportMarkdownSummary`).
2. **Isolamento absoluto por projeto:** toda consulta no `SqliteMemoryRepository` exige `projectId`; `MemoryStore.getById`, `update` e `invalidate` rejeitam acessos cruzados entre projetos.
3. **Verdade observada vs. inferência:** cada entrada declara explicitamente `origin` (`OBSERVED`, `INFERRED` ou `USER_PROVIDED`) e `sourceRef`. Respostas textuais de agentes sem evidência de ferramenta são registradas como `INFERRED`, nunca como verdade permanente.
4. **Sem segredos persistidos:** `MemoryStore` aplica `redactText` e `redactValue` antes de gravar qualquer entrada, e `ContextBridge` aplica nova passagem defensiva de redaction além de filtrar referências a arquivos sensíveis (`.env`, `.pem`, `.key`, `synapse.db`).
5. **Orçamento rigoroso e rastreável:** o `ContextBridge` nunca envia todo o histórico ao modelo; aplica seleção por prioridade, relevância e recência dentro de `maxChars` e reporta `includedSections` e `truncatedSections`.

---

## 2. Fluxo de Contexto

```mermaid
flowchart LR
    PR["ProjectRegistry\n(Identidade + Workspace)"] --> CB["ContextBridge"]
    WR["WorkRepository\n(Trabalho + Tarefa + Resultados Anteriores)"] --> CB
    MS["MemoryStore\n(Memorias Ativas do Projeto)"] --> CB
    STRAT["IContextSelectionStrategy\n(RelevancePriorityRecencyStrategy)"] --> CB
    RED["Redactor + Sensitive Path Filter"] --> CB
    CB --> BUNDLE["ContextBundle\n(systemInstruction limitada + trace)"]
    BUNDLE --> AL["AgentLoop (systemInstruction)"]
```

---

## 3. Categorias do `MemoryStore`

| Categoria | Finalidade | Peso base no `ContextBridge` |
| :--- | :--- | :---: |
| `USER_INSTRUCTIONS` | Diretrizes explícitas do operador humano | 100 |
| `CURRENT_STATE` | Estado atual observado do projeto ou tarefas concluídas | 85 |
| `ACTIVE_WORK` | Trabalhos ativos e objetivos em andamento | 80 |
| `TECHNICAL_DECISIONS` | Decisões técnicas e restrições arquiteturais | 75 |
| `KNOWN_ISSUES` | Problemas conhecidos, débitos e riscos ativos | 70 |
| `PROJECT_OVERVIEW` | Resumo e propósito do projeto | 65 |
| `PROJECT_STRUCTURE` | Organização de diretórios e módulos | 60 |
| `COMPLETED_WORK` | Resumos consolidados de trabalhos finalizados | 40 |

### Bônus de pontuação (`RelevancePriorityRecencyStrategy`)
- **Origem:** `USER_PROVIDED` (+20), `OBSERVED` (+15), `INFERRED` (+0).
- **Afinidade com o trabalho ativo:** `entry.workId === workId` (+25).
- **Relevância lexical:** sobreposição de tokens significativos entre a consulta (`query` + objetivo + tarefa atual) e título/conteúdo/origem da memória (+8 por token, até +40).
- **Desempate:** recência (`updatedAt` decrescente).

---

## 4. Ciclo de Vida e Invalidação de Memórias

- Entradas nascem com `status = 'ACTIVE'`.
- `update(projectId, memoryId, patch)` permite refinar informações ativas aplicando novamente `Redactor`.
- `invalidate(projectId, memoryId, reason)` executa **invalidação lógica** (`status = 'INVALIDATED'`, `invalidatedReason`, `invalidatedAt`), preservando a trilha auditável no SQLite enquanto exclui a entrada das consultas padrão (`includeInvalidated: false`) e do `ContextBridge`.
- Entradas invalidadas não podem ser editadas posteriormente (`MemoryError`).

---

## 5. Rastreabilidade do `ContextBundle`

Todo `ContextBundle` gerado inclui:
- `projectId`, `workId`, `taskId`, `builtAt`;
- `systemInstruction` pronta para entrega ao `AgentLoop`, estritamente $\le$ `maxChars` (padrão `12000`, piso `512`);
- `securityConstraints` inseridas no topo do contexto com prioridade máxima;
- `previousTaskResults` priorizando dependências diretas da tarefa atual;
- `relevantMemories` efetivamente incluídas;
- `includedSections` (`name`, `includedChars`, `truncated`, `itemCount`) e `truncatedSections`.

---

## 6. Limites e Extensibilidade Futura

- A busca atual usa indexação SQLite estruturada + pontuação determinística por prioridade/relevância/recência (sem embeddings, banco vetorial ou RAG).
- O contrato `IContextSelectionStrategy` permite introduzir novas estratégias locais de rankeamento sem alterar `ContextBridge`, `MemoryStore` ou `WorkEngine`.
