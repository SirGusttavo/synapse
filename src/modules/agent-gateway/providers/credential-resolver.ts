import type { ProviderKind } from "../../../kernel/stage7-types.js";
import {
  type CredentialVault,
  isReservedInternalCredentialKey,
} from "../../security/credential-vault.js";

const DEFAULT_PROVIDER_ENV_VARS: Readonly<Partial<Record<ProviderKind, readonly string[]>>> = {
  gemini: ["GEMINI_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  meta: ["META_MODEL_API_KEY", "MODEL_API_KEY", "META_API_KEY"],
};

const DEFAULT_PROVIDER_VAULT_KEYS: Readonly<Partial<Record<ProviderKind, string>>> = {
  gemini: "provider.gemini.api_key",
  openai: "provider.openai.api_key",
  anthropic: "provider.anthropic.api_key",
  meta: "provider.meta.api_key",
};

const SAFE_CREDENTIAL_KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,96}$/;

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
 * Security invariants:
 * - When an explicit `credentialRef` is supplied, ONLY that vault entry is consulted
 *   (never silently falling back across accounts to default vault keys or process.env).
 * - Checks `vault.getStatus().available` and SQLite metadata `vault.hasCredential(key)`
 *   before touching the OS credential backend (preventing false-positive configuration
 *   and avoiding OS subprocess overhead on unconfigured keys).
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

  private safeHasVaultCredential(key: string): boolean {
    if (
      !this.vault ||
      !SAFE_CREDENTIAL_KEY_PATTERN.test(key) ||
      isReservedInternalCredentialKey(key)
    ) {
      return false;
    }
    try {
      if (!this.vault.getStatus().available) {
        return false;
      }
      return this.vault.hasCredential(key);
    } catch {
      return false;
    }
  }

  private safeResolveVaultSecret(key: string): string | null {
    if (isReservedInternalCredentialKey(key) || !this.safeHasVaultCredential(key) || !this.vault) {
      return null;
    }
    try {
      const secret = this.vault.resolveSecret(key);
      return secret?.trim() || null;
    } catch {
      return null;
    }
  }

  public resolveApiKey(providerKind: ProviderKind, credentialRef?: string | null): string | null {
    const explicitRef = credentialRef?.trim();
    if (explicitRef) {
      // Explicit credentialRef pins this provider strictly to that vault key (no cross-account fallback)
      return this.safeResolveVaultSecret(explicitRef);
    }

    const defaultKey = DEFAULT_PROVIDER_VAULT_KEYS[providerKind];
    if (defaultKey) {
      const fromVault = this.safeResolveVaultSecret(defaultKey);
      if (fromVault) {
        return fromVault;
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
    const explicitRef = credentialRef?.trim();
    if (explicitRef) {
      if (this.safeHasVaultCredential(explicitRef)) {
        return { configured: true, source: "vault", credentialRef: explicitRef };
      }
      return { configured: false, source: "none", credentialRef: explicitRef };
    }

    const defaultKey = DEFAULT_PROVIDER_VAULT_KEYS[providerKind];
    if (defaultKey && this.safeHasVaultCredential(defaultKey)) {
      return { configured: true, source: "vault", credentialRef: defaultKey };
    }

    if (this.allowEnvFallback) {
      const envVars = DEFAULT_PROVIDER_ENV_VARS[providerKind] ?? [];
      for (const envName of envVars) {
        if (this.env[envName]?.trim()) {
          return { configured: true, source: "env", credentialRef: null };
        }
      }
    }

    return { configured: false, source: "none", credentialRef: null };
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
