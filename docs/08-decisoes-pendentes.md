# 08 — Decisões Arquiteturais (Registro de Aprovação Pré-Fase 1)

Este documento registra as decisões tomadas na revisão da Fase 0 que guiam o desenvolvimento do **SYNAPSE**.

| ID | Tópico | Status | Decisão Aprovada |
| :--- | :--- | :--- | :--- |
| **D-01** | Primeiro provedor de IA (Fase 3) | **Aprovado (Fase 3)** | **Google Gemini** via SDK oficial `@google/genai`, utilizando a **Interactions API (`ai.interactions.create`)** em modo stateless (`store: false`, sem `previous_interaction_id`), histórico persistido localmente no SQLite pelo `ContextManager`, credencial `GEMINI_API_KEY` e modelo padrão configurável **`gemini-3.8-flash`**. |
| **D-02** | Formato de configurações e políticas | **Aprovado** | **JSON / JSONC** com validação estrita via **Zod**. |
| **D-03** | Armazenamento de credenciais no Windows | **Aprovado** | Utilizar `.env` local protegido e ignorado pelo Git no MVP; planejar integração com o Windows Credential Manager para evolução futura; garantir que segredos nunca sejam propagados indevidamente a processos filhos. |
| **D-04** | Licença do repositório | **Aprovado** | Manter o repositório sem licença por enquanto (`"private": true` no `package.json`, sem arquivo `LICENSE`). |
| **D-05** | Ferramenta de Lint e Formatação | **Aprovado** | **Biome** (`@biomejs/biome`). |
| **D-06** | Política padrão para exclusão de arquivo único | **Aprovado** | Classificada como **`HUMAN_APPROVAL`** por padrão. |
| **D-07** | Push para o repositório remoto | **Por fase com autorização** | Fases 0, 1 e 2 publicadas após auditoria e autorização; commits da Fase 3 mantidos localmente na branch `main` até autorização explícita do operador. |

---

## Notas de Impacto Técnico

- **D-01 (Google Gemini Interactions API Stateless):** o `GeminiProvider` utiliza `ai.interactions.create` com `store: false` e modelo padrão `gemini-3.8-flash` (configurável em JSONC, `SYNAPSE_AGENT_MODEL` e `--model`), preservando `thought.signature` e ciclos completos de `function_call`/`function_result` no SQLite sem acoplamento do `AgentLoop` ao fornecedor.
- **D-02 (JSONC):** o carregador de configuração suportará comentários (`//` e `/* ... */`) e vírgulas finais em arquivos `.json`/`.jsonc` antes da validação com Zod, sem depender de parsers pesados de YAML/TOML.
- **D-03 (`.env` seguro):** o carregador de ambiente do SYNAPSE fará leitura isolada de `.env` para a configuração interna do processo pai sem exportar segredos para o ambiente dos subprocessos executados pelo `ProcessRunner`, que passa obrigatoriamente pelo `EnvSanitizer`.
- **D-05 (Biome):** toda entrega será verificada com `biome check` além de `tsc --noEmit` e `vitest run`.
- **D-06 (`HUMAN_APPROVAL`):** a matriz em [05 — Segurança e Permissões](05-seguranca-permissoes.md) e o `PolicyEngine` refletem `HUMAN_APPROVAL` como padrão para exclusão de arquivo individual no workspace.
