import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { VaultError } from "../../src/kernel/errors.js";
import {
  CredentialVault,
  type ICredentialVaultBackend,
  UnavailableCredentialBackend,
  WindowsCredentialManagerBackend,
} from "../../src/modules/security/index.js";
import { SqliteCredentialMetadataRepository, SynapseDatabase } from "../../src/storage/index.js";

function createInMemoryMockBackend(): ICredentialVaultBackend {
  const store = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret(targetName: string, secret: string) {
      store.set(targetName, secret);
    },
    getSecret(targetName: string) {
      return store.get(targetName) ?? null;
    },
    deleteSecret(targetName: string) {
      return store.delete(targetName);
    },
  };
}

describe("Security — OS Credential Vault", () => {
  it("stores only metadata in SQLite and never exposes secret values in listings or DB rows", () => {
    const db = new SynapseDatabase(":memory:");
    try {
      const vault = new CredentialVault({
        backend: createInMemoryMockBackend(),
        metadataRepository: new SqliteCredentialMetadataRepository(db.db),
      });

      const secretValue = "sk-ant-never-store-in-sqlite-999999999";
      const meta = vault.setCredential({
        key: "provider:local-oai",
        secret: secretValue,
        providerId: "local-oai",
        label: "Local Inference Token",
      });

      expect(meta.key).toBe("provider:local-oai");
      expect(JSON.stringify(meta)).not.toContain(secretValue);
      expect(JSON.stringify(vault.listCredentials())).not.toContain(secretValue);

      // Verify raw SQLite table contains ZERO secret bytes
      const rawRows = db.db.prepare("SELECT * FROM credential_registry").all();
      expect(JSON.stringify(rawRows)).not.toContain(secretValue);

      // Authorized runtime accessor retrieves secret cleanly
      expect(vault.resolveSecret("provider:local-oai")).toBe(secretValue);

      expect(vault.deleteCredential("provider:local-oai")).toBe(true);
      expect(vault.resolveSecret("provider:local-oai")).toBeNull();
      expect(vault.listCredentials()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("fails closed without plaintext fallback when OS credential store is unavailable", () => {
    const db = new SynapseDatabase(":memory:");
    try {
      const vault = new CredentialVault({
        backend: new UnavailableCredentialBackend("No keyring daemon running"),
        metadataRepository: new SqliteCredentialMetadataRepository(db.db),
      });

      const status = vault.getStatus();
      expect(status.available).toBe(false);
      expect(status.backend).toBe("unavailable");
      expect(status.reason).toContain("No keyring daemon");

      expect(() =>
        vault.setCredential({ key: "gemini:key", secret: "AIzaSyTestSecret12345678901234" }),
      ).toThrow(VaultError);
      expect(vault.listCredentials()).toHaveLength(0);
      expect(vault.resolveSecret("gemini:key")).toBeNull();
    } finally {
      db.close();
    }
  });

  it.runIf(process.platform === "win32")(
    "round-trips a temporary test secret through native Windows Credential Manager (advapi32 STDIN) and cleans up",
    () => {
      const db = new SynapseDatabase(":memory:");
      const testKey = `synapse-test-${crypto.randomUUID().slice(0, 8)}`;
      const testSecret = `synapse-dpapi-roundtrip-${crypto.randomUUID()}`;
      const backend = new WindowsCredentialManagerBackend();
      const vault = new CredentialVault({
        backend,
        metadataRepository: new SqliteCredentialMetadataRepository(db.db),
      });

      try {
        expect(vault.getStatus().available).toBe(true);
        expect(vault.getStatus().backend).toBe("windows-credential-manager");

        vault.setCredential({
          key: testKey,
          secret: testSecret,
          label: "Temporary Win32 CredMan Test",
        });

        expect(vault.resolveSecret(testKey)).toBe(testSecret);
        expect(JSON.stringify(vault.listCredentials())).not.toContain(testSecret);
      } finally {
        vault.deleteCredential(testKey);
        expect(vault.resolveSecret(testKey)).toBeNull();
        db.close();
      }
    },
  );
});
