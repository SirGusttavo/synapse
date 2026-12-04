import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HandoffError, PolicyDeniedError, ValidationError } from "../../kernel/errors.js";
import type { HandoffSigningKeyRecord } from "../../kernel/stage6-types.js";
import type { ActorRegistry } from "../handoff-ledger/index.js";
import type { CredentialVault } from "../security/index.js";

interface PersistedTrustStore {
  version: 1;
  keys: HandoffSigningKeyRecord[];
  importedPackageIds: Array<{ packageId: string; importedAt: string }>;
}

export interface HandoffSigningKeyManagerOptions {
  credentialVault: CredentialVault;
  actorRegistry?: ActorRegistry;
  /** Optional path to persist public keys and replay ledger (null/undefined for in-memory). */
  trustStorePath?: string | null;
}

/**
 * Deterministic recursive JSON canonicalization (keys sorted lexicographically at every level)
 * so Ed25519 signatures bind exact structural bytes across runtimes and OSes.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`);
  return `{${entries.join(",")}}`;
}

export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const spkiDer = keyObj.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(spkiDer).digest("hex");
}

function assertEd25519PublicKey(publicKeyPem: string): void {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new ValidationError(
      `Unsupported signing key algorithm '${keyObj.asymmetricKeyType ?? "unknown"}' (Ed25519 required)`,
    );
  }
}

/**
 * Manages Ed25519 signing keys and trusted public keys for Handoff Packages.
 * Security invariants:
 *  - Private keys are stored ONLY inside the OS CredentialVault (Windows Credential Manager / vault backend).
 *  - Private keys are NEVER written to plaintext files, logs, Git, or Handoff Packages.
 *  - Public keys, key rotation, immediate revocation, and package replay tracking live in the trust store.
 */
export class HandoffSigningKeyManager {
  private readonly credentialVault: CredentialVault;
  private readonly actorRegistry?: ActorRegistry;
  private readonly trustStorePath: string | null;
  private readonly keys = new Map<string, HandoffSigningKeyRecord>();
  private readonly importedPackages = new Map<string, string>();

  constructor(options: HandoffSigningKeyManagerOptions) {
    this.credentialVault = options.credentialVault;
    this.actorRegistry = options.actorRegistry;
    this.trustStorePath = options.trustStorePath ?? null;
    this.loadStore();
  }

  private loadStore(): void {
    if (!this.trustStorePath || !fs.existsSync(this.trustStorePath)) {
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.trustStorePath, "utf8")) as PersistedTrustStore;
      if (Array.isArray(raw.keys)) {
        for (const k of raw.keys) {
          this.keys.set(k.keyId, k);
        }
      }
      if (Array.isArray(raw.importedPackageIds)) {
        for (const entry of raw.importedPackageIds) {
          this.importedPackages.set(entry.packageId, entry.importedAt);
        }
      }
    } catch {
      // Fail-closed: corrupt trust store yields empty trust set rather than trusting arbitrary keys
      this.keys.clear();
      this.importedPackages.clear();
    }
  }

  private saveStore(): void {
    if (!this.trustStorePath) {
      return;
    }
    const dir = path.dirname(this.trustStorePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: PersistedTrustStore = {
      version: 1,
      keys: [...this.keys.values()],
      importedPackageIds: [...this.importedPackages.entries()].map(([packageId, importedAt]) => ({
        packageId,
        importedAt,
      })),
    };
    const tmp = `${this.trustStorePath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.trustStorePath);
  }

  private assertKeyAdminAuthority(
    operatorActorId: string | undefined,
    targetOwnerId: string,
  ): void {
    if (!this.actorRegistry || !operatorActorId) {
      return;
    }
    const operator = this.actorRegistry.resolveVerifiedPrincipal(operatorActorId);
    if (operator.actorKind === "HUMAN") {
      return;
    }
    if (operator.actorId !== targetOwnerId) {
      throw new PolicyDeniedError(
        `Key management denied: non-HUMAN actor '${operator.actorId}' cannot manage signing keys for '${targetOwnerId}'`,
      );
    }
  }

  public generateSigningKey(params: {
    ownerActorId: string;
    operatorActorId?: string;
    keyId?: string;
  }): HandoffSigningKeyRecord {
    const ownerActorId = params.ownerActorId.trim();
    if (!ownerActorId) {
      throw new ValidationError("ownerActorId is required to generate a signing key");
    }
    this.assertKeyAdminAuthority(params.operatorActorId, ownerActorId);

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const keyId = params.keyId?.trim() || `hkey-${crypto.randomUUID().slice(0, 12)}`;
    const vaultCredentialKey = `handoff.ed25519.${keyId}`;

    // Store private key ONLY in OS CredentialVault — never in trust store or disk
    this.credentialVault.setCredential({
      key: vaultCredentialKey,
      secret: privateKeyPem,
      label: `SYNAPSE Handoff Ed25519 Private Key (${keyId})`,
    });

    const record: HandoffSigningKeyRecord = {
      keyId,
      algorithm: "Ed25519",
      publicKeyPem,
      publicKeyFingerprint: computePublicKeyFingerprint(publicKeyPem),
      ownerActorId,
      createdAt: new Date().toISOString(),
      revokedAt: null,
      status: "ACTIVE",
      vaultCredentialKey,
    };

    this.keys.set(keyId, record);
    this.saveStore();
    return record;
  }

  public registerTrustedPublicKey(params: {
    keyId: string;
    publicKeyPem: string;
    ownerActorId: string;
    operatorActorId?: string;
  }): HandoffSigningKeyRecord {
    const keyId = params.keyId.trim();
    const ownerActorId = params.ownerActorId.trim();
    if (!keyId || !ownerActorId) {
      throw new ValidationError("keyId and ownerActorId are required");
    }
    this.assertKeyAdminAuthority(params.operatorActorId, ownerActorId);
    assertEd25519PublicKey(params.publicKeyPem);

    const existing = this.keys.get(keyId);
    const fingerprint = computePublicKeyFingerprint(params.publicKeyPem);
    if (existing && existing.publicKeyFingerprint !== fingerprint) {
      throw new PolicyDeniedError(
        `Public key substitution denied: keyId '${keyId}' is already bound to fingerprint '${existing.publicKeyFingerprint}'`,
      );
    }

    const record: HandoffSigningKeyRecord = {
      keyId,
      algorithm: "Ed25519",
      publicKeyPem: params.publicKeyPem.trim(),
      publicKeyFingerprint: fingerprint,
      ownerActorId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      revokedAt: null,
      status: "ACTIVE",
      vaultCredentialKey: existing?.vaultCredentialKey ?? null,
    };

    this.keys.set(keyId, record);
    this.saveStore();
    return record;
  }

  public exportPublicKey(keyId: string): Omit<HandoffSigningKeyRecord, "vaultCredentialKey"> {
    const record = this.keys.get(keyId);
    if (!record) {
      throw new HandoffError(`Signing key '${keyId}' not found`);
    }
    const { vaultCredentialKey: _omit, ...publicRecord } = record;
    return publicRecord;
  }

  public getKey(keyId: string): HandoffSigningKeyRecord | null {
    return this.keys.get(keyId) ?? null;
  }

  public listKeys(): HandoffSigningKeyRecord[] {
    return [...this.keys.values()];
  }

  public revokeKey(keyId: string, operatorActorId?: string): HandoffSigningKeyRecord {
    const existing = this.keys.get(keyId);
    if (!existing) {
      throw new HandoffError(`Signing key '${keyId}' not found`);
    }
    this.assertKeyAdminAuthority(operatorActorId, existing.ownerActorId);

    const revoked: HandoffSigningKeyRecord = {
      ...existing,
      status: "REVOKED",
      revokedAt: new Date().toISOString(),
    };
    this.keys.set(keyId, revoked);
    this.saveStore();
    return revoked;
  }

  public rotateKey(params: {
    previousKeyId: string;
    operatorActorId?: string;
    revokePrevious?: boolean;
  }): { previous: HandoffSigningKeyRecord; next: HandoffSigningKeyRecord } {
    const previous = this.keys.get(params.previousKeyId);
    if (!previous) {
      throw new HandoffError(`Previous signing key '${params.previousKeyId}' not found`);
    }
    this.assertKeyAdminAuthority(params.operatorActorId, previous.ownerActorId);

    const next = this.generateSigningKey({
      ownerActorId: previous.ownerActorId,
      operatorActorId: params.operatorActorId,
    });
    const updatedPrevious =
      params.revokePrevious !== false
        ? this.revokeKey(previous.keyId, params.operatorActorId)
        : previous;
    return { previous: updatedPrevious, next };
  }

  public signCanonicalPayload(params: {
    keyId: string;
    signerActorId: string;
    canonicalPayload: string;
  }): { signatureBase64: string; key: HandoffSigningKeyRecord } {
    const key = this.keys.get(params.keyId);
    if (!key) {
      throw new HandoffError(`Signing key '${params.keyId}' not found`);
    }
    if (key.status !== "ACTIVE" || key.revokedAt) {
      throw new PolicyDeniedError(`Cannot sign with revoked key '${params.keyId}'`);
    }
    if (key.ownerActorId !== params.signerActorId) {
      throw new PolicyDeniedError(
        `Signer mismatch: actor '${params.signerActorId}' is not authorized to sign with key '${params.keyId}' owned by '${key.ownerActorId}'`,
      );
    }
    if (!key.vaultCredentialKey) {
      throw new HandoffError(
        `Key '${params.keyId}' is a public-only trust record and has no local private key in CredentialVault`,
      );
    }

    const privateKeyPem = this.credentialVault.resolveSecret(key.vaultCredentialKey);
    if (!privateKeyPem) {
      throw new HandoffError(
        `Private key for '${params.keyId}' is unavailable in OS CredentialVault`,
      );
    }

    const privateKeyObj = crypto.createPrivateKey(privateKeyPem);
    const sigBuffer = crypto.sign(
      null,
      Buffer.from(params.canonicalPayload, "utf8"),
      privateKeyObj,
    );
    return {
      signatureBase64: sigBuffer.toString("base64"),
      key,
    };
  }

  public verifySignature(params: {
    keyId: string;
    signerActorId: string;
    publicKeyFingerprint: string;
    canonicalPayload: string;
    signatureBase64: string;
  }): { valid: boolean; reason: string | null } {
    const key = this.keys.get(params.keyId);
    if (!key) {
      return { valid: false, reason: `Untrusted/unknown signing keyId '${params.keyId}'` };
    }
    if (key.status !== "ACTIVE" || key.revokedAt) {
      return {
        valid: false,
        reason: `Signing key '${params.keyId}' was revoked at ${key.revokedAt ?? "unknown"}`,
      };
    }
    if (key.publicKeyFingerprint !== params.publicKeyFingerprint) {
      return {
        valid: false,
        reason: `Public key fingerprint mismatch for '${params.keyId}' (possible key substitution attack)`,
      };
    }
    if (key.ownerActorId !== params.signerActorId) {
      return {
        valid: false,
        reason: `Signer identity mismatch: key '${params.keyId}' belongs to '${key.ownerActorId}', not '${params.signerActorId}'`,
      };
    }

    try {
      const publicKeyObj = crypto.createPublicKey(key.publicKeyPem);
      const sigBuf = Buffer.from(params.signatureBase64, "base64");
      const ok = crypto.verify(
        null,
        Buffer.from(params.canonicalPayload, "utf8"),
        publicKeyObj,
        sigBuf,
      );
      if (!ok) {
        return {
          valid: false,
          reason: "Ed25519 signature verification failed (content or manifest tampered)",
        };
      }
      return { valid: true, reason: null };
    } catch {
      return { valid: false, reason: "Malformed Ed25519 signature payload" };
    }
  }

  public hasImportedPackage(packageId: string): boolean {
    return this.importedPackages.has(packageId);
  }

  public markPackageImported(packageId: string): void {
    this.importedPackages.set(packageId, new Date().toISOString());
    this.saveStore();
  }
}
