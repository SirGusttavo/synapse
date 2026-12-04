# ADR-015 — Computer Use Governado via CDP Nativo e Startup Windows sem Elevação

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Adicionar automação de navegador, inspeção desktop e inicialização automática no Windows introduz riscos de prompt injection, exfiltração de dados, dependências binárias pesadas e falhas de privilégio no Windows 11.
- **Decisão:**
  1. Implementar `CdpBrowserDriver` diretamente sobre Chrome DevTools Protocol usando o `WebSocket` nativo do Node.js 26 e o Chromium/Edge já presente no host, com perfil temporário isolado por sessão e downloads bloqueados por padrão.
  2. Governar toda ação pelo `ComputerUseGateway` com `DomainPolicyGuard` (incluindo checagem pós-redirect), `PromptInjectionGuard`, classificação de risco (`LOW`/`MODERATE`/`HIGH`), integração com `ApprovalCenter` e `ActionVerificationResult` pós-ação.
  3. Implementar `WindowsStartupManager` estritamente opt-in e por usuário: tenta `schtasks.exe /Create /SC ONLOGON /RL LIMITED` e, diante de `Acesso negado` em sessões Windows 11 não elevadas, aplica fallback seguro para `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` via `reg.exe` (`shell: false`), sempre validando caminhos absolutos e sem jamais elevar privilégios.
- **Consequências:** Automação real de navegador e inicialização no Windows funcionam nativamente sem Playwright e sem privilégios de Administrador, com auditoria completa e kill switch imediato.
