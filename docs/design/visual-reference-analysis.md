# Análise das Referências Visuais do SYNAPSE

> **Escopo deste documento:** Análise individual, comparativa e tradução arquitetural das **9 imagens de referência** anexadas na Etapa 1 para orientar a futura identidade visual e experiência do **SYNAPSE (Autonomous AI Workspace)**.
> **Importante:** Nenhuma interface gráfica, dashboard, componente web ou protótipo funcional é implementado na Etapa 1. Este documento registra exclusivamente diretrizes visuais e de experiência para etapas futuras, distinguindo explicitamente o que já existe, o que está planejado e o que são apenas referências conceituais.

---

## 1. Nota de Inventário e Transparência sobre as 9 Imagens

A inspeção individual das 9 imagens enviadas revelou dois fatos relevantes que orientam esta análise:

1. **Duplicatas exatas no conjunto:**
   - **Imagem 1** e **Imagem 2** são idênticas (*"The Anatomy of a Coding Agent Orchestrator"*).
   - **Imagem 8** e **Imagem 9** são idênticas (*"Conventional Stack vs. Local-first Stack — garden computing"*).
   - Portanto, o conjunto de 9 arquivos contém **7 composições visuais únicas**.
2. **Natureza das referências:**
   - As 9 imagens são **diagramas conceituais/arquiteturais de sistemas de agentes e arquitetura local-first**, e **não** capturas de tela de interfaces prontas (dashboards/chats).
   - Isso é altamente produtivo para o SYNAPSE: em vez de copiar o layout de um aplicativo existente, extraímos das imagens a **linguagem visual, a hierarquia mental, os códigos cromáticos semânticos, a representação de fluxos/estados e a filosofia local-first** que deverão moldar a futura interface do workspace.

---

## 2. Análise Individual das Nove Imagens

### Imagem 1 — *The Anatomy of a Coding Agent Orchestrator*
- **Composição visual e organização:** Pilha vertical de 4 cartões largos horizontais com bordas arredondadas, conectados de cima para baixo por pequenos *chevrons* direcionais centralizados. Cada cartão possui um medalhão circular de ícone à esquerda em faixa levemente sombreada, separador vertical fino e bloco textual à direita.
- **Hierarquia de informações:** Título principal forte em preto no topo; dentro de cada cartão, título em negrito seguido de descrição concisa de duas linhas (`Orchestration Layer` $\rightarrow$ `Agent Management Layer` $\rightarrow$ `Tool & Model Interface Layer` $\rightarrow$ `Execution Environment`).
- **Paleta, contraste e tipografia:** Fundo branco limpo (`#FFFFFF`), cartões brancos com acento turquesa/ciano (`#00B8A9` $\rightarrow$ `#00897B` $\rightarrow$ azul oceano no fundo), tipografia sans-serif geométrica de alta legibilidade e contraste excelente.
- **Proporções e respiro:** Espaçamento generoso interno e entre camadas; baixa densidade cognitiva, permitindo leitura instantânea da pilha de controle.
- **Relevância para o SYNAPSE:** Reforça a separação em camadas claras (Orquestração $\rightarrow$ Gestão de Agentes $\rightarrow$ Interface de Ferramentas/Modelos $\rightarrow$ Ambiente de Execução) e inspira cartões horizontais limpos para visualizar **etapas de um plano ou camadas de status do sistema**.

### Imagem 2 — *The Anatomy of a Coding Agent Orchestrator* *(duplicata exata da Imagem 1)*
- **Análise:** Conteúdo visual, tipografia, paleta e composição idênticos à Imagem 1. Mantida no inventário para rastreabilidade completa das 9 entradas; suas diretrizes consolidam-se junto à Imagem 1.

### Imagem 3 — *Fluxo Linear Client $\rightarrow$ Planner $\leftrightarrow$ Task Orchestrator $\leftrightarrow$ Sub-agents/Tools $\rightarrow$ Human-in-the-loop*
- **Composição visual e organização:** Fluxograma horizontal da esquerda para a direita em 5 estágios claros dentro de contêineres retangulares com cantos bem arredondados e borda preta fina (~2px). Setas bidirecionais entre `Planner` $\leftrightarrow$ `Task orchestrator` $\leftrightarrow$ `Sub-agents / Tools`, culminando em `Human-in-the-loop`.
- **Hierarquia e navegação mental:** Leitura sequencial imediata de ciclo de vida: entrada do cliente, planejamento explícito, orquestração de tarefas, delegação a subagentes/ferramentas e validação humana.
- **Paleta e contraste:** Minimalismo extremo (branco puro, linhas pretas, preenchimentos cinza muito claros, micro-acentos verde e laranja nos ícones). Contraste máximo com zero ruído decorativo.
- **Elementos de controle e continuidade:** Destaca o **Human-in-the-loop** como etapa de primeira classe do fluxo (não como um alerta escondido) e separa visualmente **Planner** de **Task orchestrator**.
- **Relevância para o SYNAPSE:** Tradução direta para uma **barra de progresso/pipeline de objetivo** na futura interface (`Objetivo` $\rightarrow$ `Plano` $\rightarrow$ `Execução` $\rightarrow$ `Aprovação Humana` $\rightarrow$ `Entrega`).

### Imagem 4 — *Dual-Ledger Orchestrator (Task Ledger + Progress Ledger + Stall Detection)*
- **Composição visual e organização:** Diagrama estruturado em duas zonas horizontais: (1) bloco superior `Orchestrator` delimitado por borda roxa, contendo dois "cadernos/ledgers" lado a lado (`Task Ledger` à esquerda e `Progress Ledger` à direita) e losangos de decisão (`Task complete?`, `Progress being made?`, `Stall count > 2`) levando ao selo verde `Task Complete!`; (2) faixa inferior `Agents` listando agentes especializados (`Coder`, `ComputerTerminal`, `WebSurfer`, `FileSurfer`).
- **Hierarquia de informações:** Separa visualmente **conhecimento/plano** (*Task Ledger*: fatos verificados, fatos a buscar, plano) de **execução/progresso** (*Progress Ledger*: está avançando? houve loop improdutivo? próximo passo?).
- **Paleta e indicadores de status:** Amarelo pastel para entrada (`Task`), lavanda/lilás (`#D8A8E0`) para raciocínio/orquestração, fundo cinza claro para a zona de avaliação contínua, verde sólido vibrante (`#18A508`) para conclusão (`Task Complete!`), branco com borda cinza para agentes executores.
- **Elementos de controle e continuidade:** A noção visual de **dois painéis complementares (Plano/Fatos vs. Progresso/Saúde do Loop)** e a detecção explícita de travamento (*stall*) comunicam controle real e previsibilidade.
- **Relevância para o SYNAPSE:** Excelente inspiração funcional/visual para a tela de detalhes de um `Goal`: painel de **Contexto & Plano** ao lado de um painel de **Progresso, Evidências e Detecção de Bloqueios**.

### Imagem 5 — *Arquitetura em 5 Camadas Coloridas (Client / Gateway / Orchestration / Agents / Tools)*
- **Composição visual e organização:** Grade estruturada em 5 faixas horizontais separadas por linhas tracejadas sutis, com rótulos verticais discretos na margem esquerda (`CLIENT`, `GATEWAY`, `ORCHESTRATION`, `AGENTS`, `TOOLS`) e legenda cromática no rodapé.
- **Hierarquia e categorização semântica:** Cada camada funcional recebe uma família cromática pastel coerente e de baixa saturação:
  - `Client`: cinza quente neutro;
  - `Gateway`: índigo/lavanda suave (`API Gateway`, `Task Queue`, `Session Manager`);
  - `Orchestration`: menta/esmeralda suave (`Planner / Router`, `DAG Executor`, `Retry & Fallback`, `Observability & Tracing`);
  - `Agents`: terracota/coral suave (`Research`, `Code`, `Data`, `Reviewer`);
  - `Tools`: âmbar/areia suave (`Web Search`, `Code Sandbox`, `Vector DB / SQL`, `External APIs`).
- **Tipografia e proporções:** Fundo creme muito suave (`#FAFAF7`), tipografia limpa e moderna, cartões uniformes com bordas coloridas finas (1px) no mesmo matiz mais escuro do preenchimento.
- **Relevância para o SYNAPSE:** O **sistema de cores semânticas suaves por domínio** (distinguindo entrada, orquestração, agentes e ferramentas sem cansar a vista) é diretamente reaproveitável em badges, filtros e cartões de atividade. *(Nota: tecnologias citadas na imagem como `Redis / SQS / Kafka` e `Vector DB` não fazem parte da arquitetura local-first do SYNAPSE).*

### Imagem 6 — *Supervisor Central e Agentes Especializados (Hub-and-Spoke)*
- **Composição visual e organização:** Hierarquia vertical centralizada em pirâmide: `User` no topo $\leftrightarrow$ `Orchestrator (Central Supervisor)` no centro $\leftrightarrow$ 3 `Specialized Agents` na linha intermediária $\rightarrow$ barras `Tools` $\rightarrow$ caixa tracejada `External System / APIs / Knowledge Bases` na base.
- **Paleta e contraste:** Azul marinho corporativo sólido (`#003893`) para o núcleo decisório e agentes, azul médio (`#4285F4`) para ferramentas, azul bem claro tracejado para sistemas externos, sobre fundo branco puro. Setas rotuladas (`Task Delegation` / `Results`).
- **Sensação transmitida:** Autoridade centralizada, delegação clara e retorno estruturado de resultados ao supervisor.
- **Limitação estética:** Contraste um pouco mais "corporativo/apresentação de slides" e blocos sólidos pesados quando comparado à leveza editorial das Imagens 5, 7 e 8.
- **Relevância para o SYNAPSE:** Útil para representar visualmente a **árvore de delegação** (Objetivo principal $\rightarrow$ Subtarefas $\rightarrow$ Ferramentas usadas), mas sua paleta azul saturada não deve dominar a interface inteira.

### Imagem 7 — *Enterprise Boundary: Triggers $\rightarrow$ Orchestrator $\rightarrow$ Agents $\rightarrow$ Shared Infrastructure $\rightarrow$ Governance*
- **Composição visual e organização:** Diagrama contido em um perímetro tracejado externo (`Enterprise boundary`) com 5 níveis muito bem equilibrados:
  1. **Fontes de gatilho no topo** (cinza claro): `Human intent`, `Event streams`, `Scheduled jobs`;
  2. **Orquestrador** (lilás suave): `Intent parsing · task decomposition · routing`;
  3. **Agentes especializados** (verde-menta e pêssego suave): `Research`, `Code`, `Action`, `Analytics`;
  4. **Infraestrutura compartilhada** em caixa tracejada interna (azul-gelo): `Memory store`, `Tool registry`, `Message bus`, `Auth & secrets`;
  5. **Faixa de governança na base** (âmbar suave): `Policy guard`, `Audit & trace`, `Human-in-loop`.
- **Paleta, contraste e proporções:** Uma das composições mais refinadas do conjunto. Fundo off-white sereno, bordas de 1px precisas, excelente hierarquia tipográfica (título em negrito + subtítulo explicativo curto em cinza/matiz secundário), baixa saturação e altíssima legibilidade.
- **Relevância para o SYNAPSE:** É a referência conceitual e estética mais próxima do SYNAPSE: coloca explicitamente a **fronteira de segurança**, a **infraestrutura compartilhada (Memory, Tool Registry, Auth & Secrets)** e a **camada permanente de Governança (`Policy guard`, `Audit & trace`, `Human-in-loop`)** como pilares visíveis do sistema.

### Imagem 8 — *Conventional Stack vs. Local-first Stack (garden computing)*
- **Composição visual e organização:** Comparação lado a lado sobre fundo preto puro (`#000000`). Cartões cinza-escuro minimalistas (`#3A3A3A`), nós circulares claros conectados por linhas ortogonais limpas e apenas 2 acentos de alta precisão: anel dourado (`Authoritative State`) e seta laranja-coral (`UPDATE`) mostrando o laço imediato no cliente no modelo *Local-first*.
- **Tipografia e contraste:** Sans-serif limpa, branca de alto contraste, com rótulos secundários em cinza médio. Zero bordas desnecessárias, zero gradientes ruidosos.
- **Sensação transmitida:** Sofisticação técnica, precisão de ferramenta de engenharia, velocidade local e soberania dos dados.
- **Relevância para o SYNAPSE:** Define a referência principal para o **modo escuro (Dark Mode)** do SYNAPSE — superfície escura sóbria, acentos cromáticos cirúrgicos reservados exclusivamente para **estado ativo, ações pendentes e alertas**, reforçando a identidade *local-first*.

### Imagem 9 — *Conventional Stack vs. Local-first Stack (garden computing)* *(duplicata exata da Imagem 8)*
- **Análise:** Conteúdo visual idêntico à Imagem 8. Consolidada junto à análise da Imagem 8 para preservar rastreabilidade das 9 imagens recebidas.

---

## 3. Análise Comparativa do Conjunto

### Padrões Visuais Recorrentes
1. **Arquitetura modular em camadas e blocos contidos:** Todas as 7 referências únicas organizam informações complexas em contêineres bem delimitados, com rótulos claros de escopo (bordas sutis ou caixas tracejadas de fronteira).
2. **Semântica cromática por papel funcional (nunca decorativa):** Cores servem para distinguir papéis do sistema (ex.: Orquestração vs. Agentes vs. Ferramentas vs. Governança/Aprovação vs. Concluído).
3. **Fluxo explícito de estado e decisão:** Setas direcionais, estágios nomeados e selos de conclusão/bloqueio tornam o estado interno do sistema legível em um relance.
4. **Tipografia geométrica limpa com pares `Título + Subtítulo operacional`:** Quase todos os cartões combinam um título curto em peso semibold/bold com 1–2 linhas de contexto factual (capacidade, estado ou motivo).
5. **Governança e Human-in-the-loop visíveis:** Presentes em destaque nas Imagens 3, 4 e 7.

### Conflitos de Linguagem Visual a Resolver
- **Modo Claro Editorial (Imagens 5 e 7) vs. Modo Escuro Minimalista Técnico (Imagem 8/9):** Em vez de misturá-los caoticamente, o SYNAPSE deve adotar uma **paleta semântica unificada com suporte nativo a Light Mode (inspirado nas Imagens 5 e 7) e Dark Mode (inspirado na Imagem 8)**, compartilhando os mesmos tokens de cor semântica (esmeralda/menta para execução/sucesso, âmbar para governança/aprovação, índigo/violeta para orquestração/planejamento, coral/vermelho para erro/bloqueio).
- **Corporativo Pesado (Imagem 6) e Ícones Ilustrativos (Imagem 1) vs. Precisão Técnica (Imagens 3, 7 e 8):** A linguagem do SYNAPSE deve rejeitar blocos azul-marinho saturados pesados e ilustrações caricatas (robôs com sorriso), optando pela **iconografia linear fina, superfícies calmas e acentos cirúrgicos** das Imagens 3, 7 e 8.

### Elementos que NÃO Combinam com o SYNAPSE (Evitar)
- Infraestrutura distribuída de nuvem pesada (`Redis / SQS / Kafka`, `Vector DB` externo, `SSO` corporativo multi-tenant — presentes nas Imagens 5 e 7 apenas como contexto enterprise genérico).
- Estética de "chatbot puro" (uma única caixa de texto ocupando 100% da tela sem visão de projetos, planos ou aprovações).
- Poluição visual com dezenas de cores vibrantes simultâneas ou blocos sólidos muito escuros sobre fundo branco.

---

## 4. Diretrizes de Identidade Visual e Organização do Futuro Workspace

### 4.1. Diretrizes de Identidade Visual
- **Personalidade:** *Local-first, preciso, transparente, calmo e sob controle.* Deve transmitir a sensação de uma **bancada de controle de engenharia**, não de um chat casual nem de um painel corporativo burocrático.
- **Sistema de Tokens Semânticos (Base para Light e Dark Mode):**
  - **Superfícies:** Off-white quente (`#FAFAF7`/`#F8F9FA`) + branco puro no Light Mode; grafite profundo (`#0D0F12`/`#16191F`) + superfícies elevadas (`#1F242D`) no Dark Mode (evitando preto `#000000` absoluto em áreas longas de leitura, mantendo o contraste limpo da Imagem 8).
  - **Semântica de papéis (baixa saturação em fundos, alta precisão em bordas/badges):**
    - **Orquestração / Plano:** Índigo / Violeta suave (ref. Imagens 5 e 7).
    - **Execução Ativa / Concluído:** Esmeralda / Turquesa técnico (ref. Imagens 1, 4 e 5).
    - **Governança / Aprovação Humana (`HUMAN_APPROVAL` / `CONDITIONAL`):** Âmbar / Ouro (ref. Imagens 7 e 8).
    - **Bloqueio / Erro / Negado (`DENIED` / `INDETERMINATE`):** Coral / Vermelho controlado (ref. Imagem 8).
    - **Infraestrutura Local / Ferramentas:** Azul-ardósia / Neutro frio (ref. Imagens 5 e 7).
- **Tipografia:** Sans-serif limpa para interface (ex.: Inter / Segoe UI Variable) + Monospace de alta precisão (ex.: JetBrains Mono / Cascadia Code) obrigatória para caminhos de arquivos, `call_id`, comandos, diffs, hashes e contadores de tokens.

### 4.2. Proposta de Organização Visual do Futuro Workspace (Não Implementada Nesta Etapa)
Combinando o **Dual-Ledger** (Imagem 4), o **Pipeline com Human-in-the-loop** (Imagem 3), a **Fronteira + Faixa de Governança** (Imagem 7) e o **Estado Local-First** (Imagem 8):

1. **Barra Lateral Esquerda (Navegação por Projetos e Escopo):**
   - Seletor de **Projetos registrados** (ex.: `THE CUBE`, `SYNAPSE`) com indicador de raiz autorizada e modo de política (`READ`, `STRICT`, `BALANCED`).
   - Navegação enxuta orientada a trabalho: `Objetivos & Planos`, `Fila de Aprovações` (com badge numérico), `Histórico & Auditoria`, `Providers & Limites`, `Memória do Projeto`.
2. **Área Central (Workspace de Atividade — Modelo Dual-Ledger):**
   - **Cabeçalho do Objetivo:** Intenção original, status atual na máquina de estados, barra de progresso por etapa (`Planejado` $\rightarrow$ `Executando` $\rightarrow$ `Verificando` $\rightarrow$ `Concluído`) e botão de Pausa/Cancelar.
   - **Coluna Principal (Plano & Execução):** Lista estruturada de subtarefas (`WorkItems`), mostrando qual agente/provider e ferramenta executou cada etapa, arquivos tocados e resultados/evidências verificáveis.
   - **Painel Lateral Contextual (Fatos, Aprovações & Progresso):**
     - Cartões de **Aprovação Humana Pendente** em destaque âmbar (ferramenta, caminho canônico, riscos detectados, diff/parâmetros sanitizados, botões `Aprovar` / `Negar`).
     - **Status de Contexto & Progresso:** Contexto recuperado do projeto, orçamento de tokens da sessão, detecção de bloqueios/stalls e artefatos gerados.
3. **Faixa Inferior / Status Bar (Governança & Saúde Local-First):**
   - Estado do banco SQLite local (proteção NTFS ativa), estado do `WorkspaceLock`, disponibilidade dos providers configurados (local vs. nuvem, sem fallback pago automático) e atalho para a trilha de auditoria.

---

## 5. Relação entre Elementos Visuais e Capacidades Reais do SYNAPSE

| Elemento Visual de Referência | Capacidade Correspondente no SYNAPSE | Status Real Atual |
| :--- | :--- | :--- |
| **Camada de Execução & Ferramentas** (Imgs 1, 5, 6) | `ExecutionEngine`, `NodeProcessRunner` (`shell: false`), `FileManager` (7 tools), `GitManager` (13 tools), `PowerShellAdapter` | **Implementado** (Fases 1–2) |
| **Faixa de Governança: Policy Guard, Audit & Human-in-the-loop** (Imgs 3, 7) | `PolicyEngine` extensível, `WorkspaceGuard`, `Redactor`, `EnvSanitizer`, `AuditService`, `IApprovalHandler` | **Implementado** (Fases 1–3, aprimorado na Etapa 1) |
| **Armazenamento Local-First com Estado Autoritativo Local** (Img 8) | `SynapseDatabase` (`node:sqlite` + WAL + `busy_timeout` + NTFS DACLs via `icacls`), `agent_tool_calls` (`args_digest` SHA-256) | **Implementado** (Fases 1–3, estabilizado na Etapa 1) |
| **Camada de Interface de Modelos** (Imgs 1, 5) | `AgentGateway`, contrato `IAgentProvider` agnóstico com metadados, `GeminiProvider` (Interactions API `store: false`) | **Implementado para Gemini** (contrato desacoplado na Etapa 1; novos providers na Etapa 3) |
| **Planner + Task Orchestrator + Dual-Ledger (`Task Ledger` / `Progress Ledger`)** (Imgs 3, 4, 5) | `ProjectRegistry`, `WorkEngine` (`Goal -> Plan -> WorkItem` DAG), `MemoryStore` e `ContextBridge` | **Planejado para Etapa 2** (não implementado ainda) |
| **Gatilhos de Eventos e Tarefas Agendadas (`Event streams`, `Scheduled jobs`)** (Img 7) | `Scheduler` local e `Sentinel` escopado em pastas autorizadas | **Planejado para Etapas 4–5** (não implementado ainda) |
| **Interface Web / Workspace Visual** (Imgs 5, 7, 8) | Local Web Workspace UI (`localhost` + SSE consumindo `SynapseEventBus`) | **Planejado para Etapa 4** (após validação do E2E via CLI) |
| **`Redis / SQS / Kafka`, `SSO`, `WebSurfer`, `CRM/ERP`** (Imgs 4, 5, 7) | *Não adotados no núcleo* — substituídos por arquitetura local-first sobre SQLite ou adiados como conectores opcionais futuros | **Fora de escopo** (referência apenas conceitual) |
