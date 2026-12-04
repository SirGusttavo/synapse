# 18 — Computer Use Gateway, Windows Startup Integration & Autonomous Diagnostics

## 1. Computer Use Gateway (`src/modules/computer-use/`)

O `ComputerUseGateway` habilita automação controlada de navegador e inspeção de desktop **sem criar uma segunda arquitetura de governança**. Todas as ações são auditadas em `computer_use_actions` (Migration `015`), respeitam políticas de domínio e passam pelo `ApprovalCenter` em operações sensíveis.

### Browser Agent Nativo via CDP (`CdpBrowserDriver`)
- Utiliza o Chromium/Chrome/Edge já instalado localmente via **Chrome DevTools Protocol (CDP)** sobre `WebSocket` nativo do Node.js 26 — zero dependência pesada de Playwright.
- Cada sessão abre um perfil temporário isolado (`--user-data-dir` removido ao encerrar), **não armazena cookies/credenciais em texto puro** e bloqueia downloads por padrão (`Browser.setDownloadBehavior: deny`).
- Suporta `navigate`, `inspect`, `extract`, `fill`, `click`, `captureBrowserScreenshot` e encerramento imediato (`stopSession` / `stopAllSessions`).

### Segurança de Computer Use
- **`DomainPolicyGuard`**: permite apenas `http:` / `https:` (bloqueando `file://`, `javascript:`, `data:`), aplica `allowedDomains` e `blockedDomains` (ex.: `169.254.169.254`, `metadata.google.internal`), verifica **destinos pós-redirect** e bloqueia domínios desconhecidos sob `PENDING_APPROVAL`.
- **`PromptInjectionGuard`**: analisa conteúdo textual de páginas externas contra padrões de prompt injection, tentativa de override de política, autoaprovação e exfiltração de segredos; todo conteúdo raspado é rotulado com `untrustedExternalData: true`.
- **Classificação de risco e Aprovação:**
  - `LOW`: navegação em domínio autorizado, inspeção DOM, extração textual, screenshot, inspeção de janelas desktop.
  - `MODERATE`: preenchimento de rascunhos não sensíveis, clique seguro, domínio desconhecido.
  - `HIGH`: cliques/campos envolvendo envio, publicação, exclusão, pagamento, credenciais ou ações desktop — exigem aprovação humana explícita (`PENDING_APPROVAL`, nunca autoaprovados pelo modelo).
- **Verificação Pós-Ação (`ActionVerificationResult`):** operações como `fill` e `click` verificam presença do elemento, correspondência exata do valor no DOM e estabilidade da URL; falhas interrompem e registram `FAILED`.

### Desktop Adapter (`WindowsDesktopAdapter`)
- Em Windows, inspeciona janelas visíveis com identificadores estruturados (`processName`, `processId`, `hwnd`, `title`, `controlType`) e captura screenshots via `.NET System.Drawing` (`shell: false`), priorizando elementos identificáveis em vez de coordenadas fixas.

---

## 2. Integração com Inicialização do Windows (`src/modules/windows-integration/`)

### Comandos CLI (Estreitamente Opt-In)
- `synapse daemon install-startup [--mode DAEMON_ONLY|DAEMON_AND_UI]`
- `synapse daemon uninstall-startup`
- `synapse daemon startup-status`

### Privilégios Mínimos e Comportamento no Windows 11
- Valida caminhos absolutos de `node.exe`, `dist/cli/main.js` e workspace (rejeitando caminhos relativos ou metacaracteres de shell) e nomes de tarefa seguros (`/^[A-Za-z0-9_-]{3,64}$/`).
- Tenta primeiro registrar via `schtasks.exe /Create /F /SC ONLOGON /RL LIMITED` (por usuário). Em sessões padrão sem elevação administrativa do Windows 11 onde `/SC ONLOGON` retorna `Acesso negado`, aplica fallback automático e idempotente para o registro de logon por usuário **`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`** via `reg.exe` (`shell: false`), sem jamais solicitar elevação de Administrador nem instalar serviço de sistema.
- **Nunca é ativado silenciosamente.**

### Recuperação Controlada Pós-Boot (`runControlledBootRecovery`)
1. Verifica `ProcessLeaseManager` (`DAEMON_LEASE_KEY`) para impedir instância duplicada.
2. Executa `WorkRecoveryService.recoverAllActiveWorks()` sem reexecutar cegamente tarefas com efeitos colaterais.
3. Avalia agendamentos perdidos respeitando `missedRunPolicy` (`SKIP`, `RUN_ONCE`, `RUN_IF_RELEVANT`, `REQUIRE_APPROVAL`) — nunca executando tarefas que exijam aprovação humana automaticamente.

---

## 3. Goal Manager & Autonomous Diagnostics (`src/modules/system-diagnostics/`)

- **`GoalManager`**: acompanha objetivos de longo prazo (`long_term_goals`), ligando `projectIds`, `learningGoalIds`, `workIds` e marcos verificáveis (`milestones` com `evidence`), calculando progresso apenas sobre marcos concluídos.
- **`AutonomousDiagnosticsService`**: monitora saúde real de Provedores Locais, Daemon/Leases, Scheduler (atrasos), ResourceManager, Índice Semântico, Ambiente Audiovisual, Computer Use e Windows Startup — propondo correções sem alterar configurações críticas automaticamente.

---

## 4. Limitações Reais Documentadas

1. **Ollama / Whisper / FFmpeg no host de validação:** nesta máquina Windows específica, `ollama`, `ffmpeg`, `ffprobe` e motores Whisper não estavam pré-instalados no `PATH`; portanto, a integração real com esses binários foi validada contra servidores HTTP locais compatíveis com Ollama e provedores controlados, enquanto a detecção de ausência real do host foi verificada sem fabricar resultados.
2. **Automação Desktop interativa (mouse/teclado):** limitada nesta etapa à inspeção estruturada de janelas e captura de tela; ações mutantes de teclado/mouse ficam sob aprovação `HIGH` e recomenda-se evoluir a camada UI Automation completa em etapa futura.
3. **Projeto externo THE CUBE:** permanece fora do escopo por ausência de acesso ao repositório.
