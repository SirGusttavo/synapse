# 09 — Preparação Arquitetural da Etapa 2 (Blueprint Técnico)

> **Escopo deste documento:** Especificação técnica e contratos de fronteira preparados durante a **Etapa 1** para orientar a futura implementação da **Etapa 2** (`ProjectRegistry`, `WorkEngine`, `Planner`, `WorkRepository`, `WorkItem`, `MemoryStore` e `ContextBridge`). **Nenhum desses módulos foi implementado na Etapa 1.**

---

## 1. Como a Etapa 1 Habilitou a Etapa 2

A Etapa 1 removeu todos os bloqueadores estruturais identificados na auditoria da Fase 0:

1. **Núcleo puro (`src/kernel/`) e grafo acíclico (0 ciclos):** novos módulos da Etapa 2 podem importar exclusivamente tipos, erros, contratos e o `SynapseEventBus` de `src/kernel/`, sendo montados no *composition root* `src/runtime/runtime.ts`.
2. **SQLite estabilizado (`src/storage/`):** `PRAGMA busy_timeout = 5000`, registro centralizado `ALL_MIGRATIONS` em `src/storage/migrations/index.ts`, índices de sessão (`idx_tasks_session_id`, `idx_audit_session_id`) e detecção explícita de `SQLITE_BUSY` prontos para receber novas migrations numeradas (`004+`).
3. **`PolicyEngine` extensível (`OperationPolicyRegistry` + `.synapse/policy.jsonc`):** novos módulos registram seus classificadores (`OperationPolicyClassifier`) sem editar o núcleo de segurança, herdando *fail-closed*, `WorkspaceGuard`, `inputDigest` SHA-256 e precedência *most-restrictive wins*.
4. **Gateway agnóstico (`IAgentProvider` + `ProviderMetadata`):** permite que o futuro `WorkEngine` e `Planner` selecionem modelos/provedores por localidade (`local` vs `cloud`), classe de custo e capacidades reais sem acoplamento à Gemini Interactions API.
5. **Preservação de `ExecutionResult.data` sanitizado e limitado:** garante que ferramentas estruturadas de projeto, trabalho e memória devolvam dados tipados confiáveis para o `AgentLoop` e o `ContextBridge`.
6. **Direção visual e de UX documentada (`docs/design/visual-reference-analysis.md`):** traduz as 9 referências visuais (incluindo o padrão Dual-Ledger e arquitetura local-first) em diretrizes objetivas para futuras interfaces sem antecipar implementação de UI.

---

## 2. Fronteiras e Contratos Planejados para a Etapa 2

### 2.1 `ProjectRegistry` (`src/modules/project-registry/`)

- **Responsabilidade:** cadastrar, resolver e inspecionar projetos/workspaces locais autorizados, associando caminho canônico, metadados de stack/repositório Git e políticas específicas de projeto (`.synapse/policy.jsonc`).
- **Persistência planejada (Migration `004`):** tabela `projects` (`id`, `name`, `root_path` UNIQUE, `default_branch`, `policy_path`, `metadata_json`, `created_at`, `updated_at`).
- **Contrato inicial sugerido:**

```ts
export interface ProjectRecord {
  id: string;
  name: string;
  canonicalRootPath: string;
  defaultBranch: string | null;
  policyFilePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IProjectRegistry {
  registerProject(input: { name: string; rootPath: string }): ProjectRecord;
  getProjectById(id: string): ProjectRecord | null;
  resolveProjectByPath(candidatePath: string): ProjectRecord | null;
  listProjects(): ProjectRecord[];
  unregisterProject(id: string): boolean;
}
```

- **Segurança:** todo `rootPath` passa por `resolveCanonicalPath` + validação de inexistência de reparse points/UNC; alternância de projeto nunca mescla `WorkspaceLock` nem relaxa a política global.

---

### 2.2 `WorkEngine`, `Planner`, `WorkRepository` e `WorkItem` (`src/modules/work-engine/`)

- **Responsabilidade:** elevar o SYNAPSE de sessões ad-hoc para um motor de execução orientada a objetivos persistentes com arquitetura **Dual-Ledger** (alinhada à análise visual da Imagem 4 em `docs/design/visual-reference-analysis.md`):
  - **Task Ledger (`WorkItem` / planos):** objetivos, subtarefas, critérios de aceitação, dependências e estado durável.
  - **Progress Ledger (avaliação iterativa):** rastreamento de avanço, detecção de estagnação (*stall count*) e acionamento de replanejamento pelo `Planner` ou pausa para intervenção humana.
- **Persistência planejada (Migration `005`):** tabelas `work_items`, `work_steps` e `work_ledger_entries`, vinculadas por `project_id` e `session_id` (aproveitando os índices de sessão criados na Etapa 1).
- **Contratos iniciais sugeridos:**

```ts
export type WorkItemStatus =
  | "DRAFT"
  | "PLANNED"
  | "IN_PROGRESS"
  | "BLOCKED"
  | "AWAITING_REVIEW"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export interface WorkItem {
  id: string;
  projectId: string;
  parentId: string | null;
  title: string;
  objective: string;
  status: WorkItemStatus;
  priority: number;
  stallCount: number;
  acceptanceCriteria: string[];
  linkedSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IWorkRepository {
  createWorkItem(item: WorkItem): void;
  updateWorkItem(item: WorkItem): void;
  findWorkItemById(id: string): WorkItem | null;
  listByProject(projectId: string, status?: WorkItemStatus): WorkItem[];
}

export interface IPlanner {
  draftPlan(input: {
    projectId: string;
    objective: string;
    contextSummary: string;
  }): Promise<{ steps: Array<{ title: string; description: string; acceptanceCriteria: string[] }> }>;
}

export interface IWorkEngine {
  createObjective(input: { projectId: string; title: string; objective: string }): Promise<WorkItem>;
  advanceWorkItem(workItemId: string, signal?: AbortSignal): Promise<WorkItem>;
  pauseWorkItem(workItemId: string, reason: string): WorkItem;
}
```

- **Segurança:** o `WorkEngine` nunca executa ferramentas diretamente; toda ação concreta continua obrigatoriamente atravessando `AgentLoop -> ToolCallDispatcher -> TaskManager -> PolicyEngine -> WorkspaceLock -> ExecutionEngine`.

---

### 2.3 `MemoryStore` (`src/modules/memory-store/`)

- **Responsabilidade:** persistir fatos operacionais, decisões arquiteturais, preferências do projeto e resumos verificados localmente no SQLite com escopo explícito (`global` vs `project`), TTL/expiração opcional e busca determinística (FTS5 ou indexação estruturada sem dependência de nuvem).
- **Persistência planejada (Migration `006`):** tabela `memory_entries` (`id`, `scope`, `project_id`, `namespace`, `key`, `content_sanitized`, `source_task_id`, `created_at`, `updated_at`).
- **Contrato inicial sugerido:**

```ts
export type MemoryScope = "global" | "project";

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  projectId: string | null;
  namespace: string;
  key: string;
  content: string;
  sourceTaskId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IMemoryStore {
  put(entry: Omit<MemoryEntry, "id" | "createdAt" | "updatedAt">): MemoryEntry;
  get(scope: MemoryScope, namespace: string, key: string, projectId?: string | null): MemoryEntry | null;
  search(query: { projectId?: string; namespace?: string; text?: string; limit?: number }): MemoryEntry[];
  remove(id: string): boolean;
}
```

- **Segurança obrigatória:** todo conteúdo gravado no `MemoryStore` passa obrigatoriamente por `redactText` / `redactValue` (incluindo proteção de chaves PEM e JWTs introduzida na Etapa 1); escritas e remoções expostas como ferramentas ao agente devem ser classificadas via `OperationPolicyClassifier` registrado no `OperationPolicyRegistry`.

---

### 2.4 `ContextBridge` (`src/modules/context-bridge/`)

- **Responsabilidade:** montar um pacote de contexto estruturado e limitado por orçamento de caracteres/tokens combinando:
  1. Metadados do projeto ativo (`ProjectRegistry`);
  2. Estado atual do `WorkItem` e do Progress Ledger (`WorkEngine`);
  3. Memórias relevantes e já sanitizadas (`MemoryStore`);
  4. Janela recente de execução (`ContextManager`).
- **Contrato inicial sugerido:**

```ts
export interface ContextBundle {
  systemInstruction: string;
  projectSummary: string;
  activeWorkSummary: string | null;
  relevantMemories: MemoryEntry[];
  estimatedChars: number;
  truncatedSections: string[];
}

export interface IContextBridge {
  buildContextBundle(input: {
    projectId: string;
    workItemId?: string;
    prompt: string;
    maxChars: number;
  }): ContextBundle;
}
```

- **Segurança e custos:** o `ContextBridge` respeita estritamente o teto `maxChars`, nunca injeta arquivos sensíveis (`.env`, chaves privadas), aplica redaction defensiva e sinaliza explicitamente `truncatedSections` para transparência e previsibilidade de custo em provedores em nuvem.

---

## 3. Ordem Recomendada de Execução na Etapa 2

1. **`ProjectRegistry` + Migration `004`** (fundação multi-projeto isolada).
2. **`MemoryStore` + Migration `005`** + classificador `OperationPolicyClassifier` + testes anti-vazamento.
3. **`WorkRepository` / `WorkItem` / `WorkEngine` / `Planner` + Migration `006`** + eventos tipados no `SynapseEventBus`.
4. **`ContextBridge`** conectando `ProjectRegistry`, `WorkEngine` e `MemoryStore` ao `AgentLoop` de forma opcional e retrocompatível.
5. **Subcomandos CLI (`synapse project`, `synapse work`, `synapse memory`)** consumindo exclusivamente `SynapseRuntime`.
