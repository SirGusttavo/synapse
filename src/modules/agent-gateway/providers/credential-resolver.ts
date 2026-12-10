import type { ProviderKind } from "../../../kernel/stage7-types.js";
import type { CredentialVault } from "../../security/credential-vault.js";

const DEFAULT_PROVIDER_ENV_VARS: Readonly<Partial<Record<ProviderKind, readonly string[]>>> = {
  gemini: ["GEMINI_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
};

const DEFAULT_PROVIDER_VAULT_KEYS: Readonly<Partial<Record<ProviderKind, string>>> = {
  gemini: "provider.gemini.api_key",
  openai: "provider.openai.api_key",
  anthropic: "provider.anthropic.api_key",
};

export interface ProviderCredentialResolverOptions {
  credentialVault?: CredentialVault;
  /** Optional explicit static/env map (e.g. from process.env or .env loader). Never logged or serialized. */
  env?: Readonly<Record<string, string | undefined>>;
  allowEnvFallback?: boolean;
}

export interface CredentialResolutionMetadata {
  configured: boolean;
  source: "vault" | "env" | "none";
  credentialRef: string | null;
}

/**
 * Resolves provider API keys securely without ever exposing raw secrets in logs,
 * error details, config records, or API responses.
 *
 * Resolution priority:
 * 1. Explicit `credentialRef` in OS CredentialVault
 * 2. Standard provider key in OS CredentialVault (e.g. `provider.openai.api_key`)
 * 3. Optional environment fallback (e.g. `OPENAI_API_KEY`) when enabled
 */
export class ProviderCredentialResolver {
  private readonly vault?: CredentialVault;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly allowEnvFallback: boolean;

  constructor(options: ProviderCredentialResolverOptions = {}) {
    this.vault = options.credentialVault;
    this.env = options.env ?? process.env;
    this.allowEnvFallback = options.allowEnvFallback ?? true;
  }

  public resolveApiKey(providerKind: ProviderKind, credentialRef?: string | null): string | null {
    if (this.vault) {
      if (credentialRef?.trim() && this.vault.hasCredential(credentialRef.trim())) {
        const direct = this.vault.resolveSecret(credentialRef.trim());
        if (direct?.trim()) {
          return direct.trim();
        }
      }
      const defaultKey = DEFAULT_PROVIDER_VAULT_KEYS[providerKind];
      if (
        defaultKey &&
        defaultKey !== credentialRef?.trim() &&
        this.vault.hasCredential(defaultKey)
      ) {
        const fallbackVault = this.vault.resolveSecret(defaultKey);
        if (fallbackVault?.trim()) {
          return fallbackVault.trim();
        }
      }
    }

    if (this.allowEnvFallback) {
      const envVars = DEFAULT_PROVIDER_ENV_VARS[providerKind] ?? [];
      for (const envName of envVars) {
        const value = this.env[envName]?.trim();
        if (value) {
          return value;
        }
      }
    }

    return null;
  }

  /**
   * Returns non-secret metadata describing whether credentials exist and from which source.
   */
  public inspectCredential(
    providerKind: ProviderKind,
    credentialRef?: string | null,
  ): CredentialResolutionMetadata {
    if (this.vault) {
      if (credentialRef?.trim() && this.vault.hasCredential(credentialRef.trim())) {
        return { configured: true, source: "vault", credentialRef: credentialRef.trim() };
      }
      const defaultKey = DEFAULT_PROVIDER_VAULT_KEYS[providerKind];
      if (defaultKey && this.vault.hasCredential(defaultKey)) {
        return { configured: true, source: "vault", credentialRef: defaultKey };
      }
    }

    if (this.allowEnvFallback) {
      const envVars = DEFAULT_PROVIDER_ENV_VARS[providerKind] ?? [];
      for (const envName of envVars) {
        if (this.env[envName]?.trim()) {
          return { configured: true, source: "env", credentialRef: null };
        }
      }
    }

    return { configured: false, source: "none", credentialRef: credentialRef?.trim() || null };
  }

  public createKeyAccessor(
    providerKind: ProviderKind,
    credentialRef?: string | null,
  ): () => string | null {
    return () => this.resolveApiKey(providerKind, credentialRef);
  }

  public createConfiguredChecker(
    providerKind: ProviderKind,
    credentialRef?: string | null,
  ): () => boolean {
    return () => this.inspectCredential(providerKind, credentialRef).configured;
  }
}
