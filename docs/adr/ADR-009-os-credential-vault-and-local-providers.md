# ADR-009 — OS Credential Vault Fail-Closed e Provedores Locais sem Fallback Pago

- **Status:** Aceito
- **Data:** 2026-12-03
- **Contexto:** Etapa 3 — Operational Workspace & Local Intelligence

## Contexto

A introdução de múltiplos provedores de IA (Ollama, servidores OpenAI-compatible locais e provedores remotos) exigia duas garantias inegociáveis:
1. Nenhuma chave de API ou token pode ser armazenado em texto puro no SQLite, em JSON ou com criptografia caseira;
2. Erros ou indisponibilidade de um provedor local jamais podem disparar chamadas silenciosas a APIs pagas na nuvem.

## Decisão

1. **OS Credential Vault (`src/modules/security/credential-vault.ts`):**
   - No Windows (`win32`), utiliza o **Windows Credential Manager** via Win32 `advapi32.dll` (`CredWriteW`/`CredReadW`/`CredDeleteW`), trafegando segredos exclusivamente por STDIN e protegendo-os sob DPAPI do usuário;
   - Em ambientes sem backend protegido suportado, utiliza `UnavailableCredentialBackend` com comportamento estritamente **fail-closed** (`VaultError`), proibindo fallback para armazenamento em claro;
   - O SQLite (`credential_registry`, Migration `007`) persiste apenas metadados não-sensíveis (`key`, `providerId`, `label`, `backend`, timestamps).
2. **Provedores Locais (`OllamaProvider` e `OpenAICompatibleProvider`):**
   - Implementam o contrato `IAgentProvider` existente;
   - Exigem URL de *loopback* por padrão (`allowRemote: true` apenas por opt-in explícito);
   - Inspecionam capacidades reais reportadas pelo servidor (`/api/show` no Ollama) em vez de presumir suporte a *tool calling*;
   - Não possuem nenhum mecanismo de fallback automático para `GeminiProvider` em caso de falha ou timeout.
3. **Correção estrutural no `WorkEngine`:**
   - `startTaskAttempt` passa a persistir `providerId: options.providerId ?? taskToStart.assignedProvider ?? null` em vez de gravar o ID interno do executor (`"agent-loop"`) em `assignedProvider`, permitindo que o `AgentLoopTaskExecutor` resolva corretamente o provedor padrão configurado no `AgentGateway`/`ProviderManager`.

## Consequências

- **Positivas:** segredos permanecem fora do repositório, do banco SQLite e da Local API (verificado por teste real no Windows Credential Manager em `tests/security/credential-vault.test.ts` e na suíte da Local API); provedores locais operam offline sem risco de cobrança inesperada.
- **Limitações conhecidas:** backends nativos de cofre para macOS Keychain e Linux Secret Service permanecem preparados na interface `ICredentialVaultBackend` (retornando *fail-closed* `unavailable` até implementação e validação em macOS/Linux).
