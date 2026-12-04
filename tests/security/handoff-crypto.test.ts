import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HandoffError, PolicyDeniedError } from "../../src/kernel/errors.js";
import type { HandoffPackageManifest } from "../../src/kernel/stage6-types.js";
import { canonicalizeJson } from "../../src/modules/handoff-package/index.js";
import type { ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-hcrypto-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createInMemoryVaultBackend(): ICredentialVaultBackend & {
  secrets: Map<string, string>;
} {
  const secrets = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    secrets,
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret: (k, v) => {
      secrets.set(k, v);
    },
    getSecret: (k) => secrets.get(k) ?? null,
    deleteSecret: (k) => secrets.delete(k),
  };
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Stage 6.2 Frente B — Ed25519 Cryptographic Trust & Adversarial Handoff Package Tests", () => {
  it("signs with Ed25519 via CredentialVault, never leaks private key, verifies trusted signer, supports key rotation, and blocks replay", () => {
    const ws = createTempDir("synapse-hc-ws-");
    const pkgDir = createTempDir("synapse-hc-pkg-");
    const vaultBackend = createInMemoryVaultBackend();

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      credentialVaultBackend: vaultBackend,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      // Generate Ed25519 keypair: private key stored ONLY in CredentialVault
      const key = rt.handoffSigningKeys.generateSigningKey({
        ownerActorId: "antigravity-implementer",
        operatorActorId: "human-owner",
      });
      expect(key.algorithm).toBe("Ed25519");
      expect(key.status).toBe("ACTIVE");
      expect(key.publicKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(vaultBackend.secrets.size).toBe(1);

      // Export public key must NEVER expose private key material
      const exportedPub = rt.handoffSigningKeys.exportPublicKey(key.keyId);
      expect(JSON.stringify(exportedPub)).not.toContain("PRIVATE KEY");

      // Export signed v2.0.0 package
      const exported = rt.handoffPackage.exportPackage({
        outputDir: pkgDir,
        actorId: "antigravity-implementer",
        signingKeyId: key.keyId,
      });
      expect(exported.manifest.schemaVersion).toBe("2.0.0");
      expect(exported.manifest.signature?.algorithm).toBe("Ed25519");

      // Private key must NEVER appear anywhere inside the package
      const manifestRaw = fs.readFileSync(path.join(pkgDir, "manifest.json"), "utf8");
      expect(manifestRaw).not.toContain("PRIVATE KEY");

      // Verify succeeds as VERIFIED_SIGNED
      const verify = rt.handoffPackage.verifyPackage(pkgDir);
      expect(verify.valid).toBe(true);
      expect(verify.trustStatus).toBe("VERIFIED_SIGNED");
      expect(verify.signatureValid).toBe(true);
      expect(verify.signerActorId).toBe("antigravity-implementer");

      // Import succeeds with requireSignature: true (still tagged untrusted: true for content!)
      const imported = rt.handoffPackage.importPackage({
        packageDir: pkgDir,
        actorId: "antigravity-implementer",
        sourceOrigin: "verified-peer",
        requireSignature: true,
      });
      expect(imported.imported).toBe(true);
      expect(imported.trustStatus).toBe("VERIFIED_SIGNED");
      expect(imported.signatureVerified).toBe(true);
      expect(imported.untrusted).toBe(true);

      // Replay attack: importing the exact same packageId a second time is rejected
      expect(() =>
        rt.handoffPackage.importPackage({
          packageDir: pkgDir,
          actorId: "antigravity-implementer",
          sourceOrigin: "replay-attempt",
          requireSignature: true,
        }),
      ).toThrow(PolicyDeniedError);

      // Key rotation revokes previous key and activates a fresh Ed25519 key
      const rotated = rt.handoffSigningKeys.rotateKey({
        previousKeyId: key.keyId,
        operatorActorId: "human-owner",
        revokePrevious: true,
      });
      expect(rotated.previous.status).toBe("REVOKED");
      expect(rotated.next.status).toBe("ACTIVE");
      expect(rotated.next.keyId).not.toBe(key.keyId);

      // Previously signed package is now rejected because its signing key was revoked
      const postRevoke = rt.handoffPackage.verifyPackage(pkgDir);
      expect(postRevoke.valid).toBe(false);
      expect(postRevoke.trustStatus).toBe("REJECTED");
      expect(postRevoke.errors.join(" ")).toContain("revoked");
    } finally {
      rt.close();
    }
  });

  it("CRITICAL ADVERSARIAL: rejects tampered file EVEN WHEN attacker recalculates ALL SHA-256 file hashes and manifestContentSha256 without private key", () => {
    const ws = createTempDir("synapse-hc-adv-ws-");
    const pkgDir = createTempDir("synapse-hc-adv-pkg-");
    const vaultBackend = createInMemoryVaultBackend();

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      credentialVaultBackend: vaultBackend,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const key = rt.handoffSigningKeys.generateSigningKey({
        ownerActorId: "antigravity-implementer",
        operatorActorId: "human-owner",
      });

      rt.handoffPackage.exportPackage({
        outputDir: pkgDir,
        actorId: "antigravity-implementer",
        signingKeyId: key.keyId,
      });

      // 1. Tamper without recalculating hash -> rejected (SHA-256 mismatch)
      const handoffPath = path.join(pkgDir, "session-handoff.md");
      fs.appendFileSync(handoffPath, "\n# Malicious attacker edit\n");
      const unrecVerify = rt.handoffPackage.verifyPackage(pkgDir);
      expect(unrecVerify.valid).toBe(false);
      expect(unrecVerify.hashMismatches).toContain("session-handoff.md");

      // 2. Attacker recalculates ALL file SHA-256 hashes, manifestContentSha256, AND canonicalPayloadSha256 (without private key!)
      const manifestPath = path.join(pkgDir, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as HandoffPackageManifest;
      const newBuf = fs.readFileSync(handoffPath);
      const entry = manifest.files.find((f) => f.relativePath === "session-handoff.md");
      if (!entry) throw new Error("Expected session-handoff.md entry");
      entry.sha256 = sha256(newBuf);
      entry.sizeBytes = newBuf.length;

      const { manifestContentSha256: _oldM, signature, ...unsignedBase } = manifest;
      manifest.manifestContentSha256 = sha256(canonicalizeJson(unsignedBase));
      if (!signature) throw new Error("Expected signature block");
      const { signature: _omit, ...unsignedBody } = manifest;
      signature.canonicalPayloadSha256 = sha256(
        canonicalizeJson({
          domain: "synapse-handoff-package-v2",
          signedAt: signature.signedAt,
          manifest: unsignedBody,
        }),
      );
      manifest.signature = signature;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

      // Every SHA-256 hash matches — ONLY Ed25519 catches the attacker!
      const recalcVerify = rt.handoffPackage.verifyPackage(pkgDir);
      expect(recalcVerify.hashMismatches).toEqual([]);
      expect(recalcVerify.valid).toBe(false);
      expect(recalcVerify.signatureValid).toBe(false);
      expect(recalcVerify.trustStatus).toBe("REJECTED");
      expect(recalcVerify.errors.join(" ")).toContain("Ed25519 signature verification failed");

      expect(() =>
        rt.handoffPackage.importPackage({
          packageDir: pkgDir,
          actorId: "antigravity-implementer",
          sourceOrigin: "attacker",
        }),
      ).toThrow(HandoffError);
    } finally {
      rt.close();
    }
  });

  it("defeats manifest tampering, invalid signature, unknown key, public-key substitution, extra fields, schema downgrade, and enforces legacy v1 policy", () => {
    const ws = createTempDir("synapse-hc-mat-ws-");
    const vaultBackend = createInMemoryVaultBackend();

    const rt = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      credentialVaultBackend: vaultBackend,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    try {
      const key = rt.handoffSigningKeys.generateSigningKey({
        ownerActorId: "antigravity-implementer",
        operatorActorId: "human-owner",
      });

      const makeSignedCopy = (): string => {
        const dir = createTempDir("synapse-hc-case-");
        rt.handoffPackage.exportPackage({
          outputDir: dir,
          actorId: "antigravity-implementer",
          signingKeyId: key.keyId,
        });
        return dir;
      };

      // Case 1: Corrupted / invalid signature bytes
      const badSigDir = makeSignedCopy();
      const m1 = JSON.parse(
        fs.readFileSync(path.join(badSigDir, "manifest.json"), "utf8"),
      ) as HandoffPackageManifest;
      if (m1.signature) {
        m1.signature.signatureBase64 = Buffer.alloc(64, 0xaa).toString("base64");
      }
      fs.writeFileSync(path.join(badSigDir, "manifest.json"), JSON.stringify(m1, null, 2));
      expect(rt.handoffPackage.verifyPackage(badSigDir).valid).toBe(false);

      // Case 2: Unknown keyId (not registered in trust store)
      const unknownKeyDir = makeSignedCopy();
      const m2 = JSON.parse(
        fs.readFileSync(path.join(unknownKeyDir, "manifest.json"), "utf8"),
      ) as HandoffPackageManifest;
      if (m2.signature) {
        m2.signature.keyId = "hkey-unknown-attacker";
      }
      fs.writeFileSync(path.join(unknownKeyDir, "manifest.json"), JSON.stringify(m2, null, 2));
      const vUnknown = rt.handoffPackage.verifyPackage(unknownKeyDir);
      expect(vUnknown.valid).toBe(false);
      expect(vUnknown.errors.join(" ")).toContain("unknown");

      // Case 3: Public key substitution attack (attacker re-signs with own Ed25519 key under trusted keyId)
      const subDir = makeSignedCopy();
      const attackerPair = crypto.generateKeyPairSync("ed25519");
      const attackerSpki = attackerPair.publicKey.export({ type: "spki", format: "der" });
      const attackerFp = sha256(attackerSpki);
      const m3 = JSON.parse(
        fs.readFileSync(path.join(subDir, "manifest.json"), "utf8"),
      ) as HandoffPackageManifest;
      if (m3.signature) {
        m3.signature.publicKeyFingerprint = attackerFp;
        const { signature: _s, ...unsignedBody } = m3;
        const canonical = canonicalizeJson({
          domain: "synapse-handoff-package-v2",
          signedAt: m3.signature.signedAt,
          manifest: unsignedBody,
        });
        m3.signature.signatureBase64 = crypto
          .sign(null, Buffer.from(canonical, "utf8"), attackerPair.privateKey)
          .toString("base64");
      }
      fs.writeFileSync(path.join(subDir, "manifest.json"), JSON.stringify(m3, null, 2));
      const vSub = rt.handoffPackage.verifyPackage(subDir);
      expect(vSub.valid).toBe(false);
      expect(vSub.errors.join(" ")).toContain("fingerprint mismatch");

      // Also verify registering a different public key under an existing keyId is blocked
      expect(() =>
        rt.handoffSigningKeys.registerTrustedPublicKey({
          keyId: key.keyId,
          publicKeyPem: attackerPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
          ownerActorId: "antigravity-implementer",
          operatorActorId: "human-owner",
        }),
      ).toThrow(PolicyDeniedError);

      // Case 4: Extra unexpected field in manifest rejected by strict Zod schema
      const extraFieldDir = makeSignedCopy();
      const m4 = JSON.parse(
        fs.readFileSync(path.join(extraFieldDir, "manifest.json"), "utf8"),
      ) as Record<string, unknown>;
      m4.injectedPrivilege = "HUMAN_OVERRIDE";
      fs.writeFileSync(path.join(extraFieldDir, "manifest.json"), JSON.stringify(m4, null, 2));
      expect(rt.handoffPackage.verifyPackage(extraFieldDir).valid).toBe(false);

      // Case 5: Schema version tampering (changing 2.0.0 -> 9.9.9 or 1.0.0 with signature)
      const badVerDir = makeSignedCopy();
      const m5 = JSON.parse(
        fs.readFileSync(path.join(badVerDir, "manifest.json"), "utf8"),
      ) as HandoffPackageManifest;
      m5.schemaVersion = "9.9.9";
      fs.writeFileSync(path.join(badVerDir, "manifest.json"), JSON.stringify(m5, null, 2));
      expect(rt.handoffPackage.verifyPackage(badVerDir).valid).toBe(false);

      // Case 6: Legacy v1.0.0 unsigned package compatibility policy
      const legacyDir = createTempDir("synapse-hc-legacy-");
      rt.handoffPackage.exportPackage({
        outputDir: legacyDir,
        actorId: "antigravity-implementer",
      });
      const vLegacy = rt.handoffPackage.verifyPackage(legacyDir);
      expect(vLegacy.valid).toBe(true);
      expect(vLegacy.trustStatus).toBe("UNVERIFIED_LEGACY");
      expect(vLegacy.signatureValid).toBe(false);

      // Rejected when requireSignature: true
      expect(() =>
        rt.handoffPackage.importPackage({
          packageDir: legacyDir,
          actorId: "antigravity-implementer",
          sourceOrigin: "legacy-source",
          requireSignature: true,
        }),
      ).toThrow(PolicyDeniedError);

      // Accepted strictly as UNVERIFIED_LEGACY when allowUnsignedLegacy: true
      const importedLegacy = rt.handoffPackage.importPackage({
        packageDir: legacyDir,
        actorId: "antigravity-implementer",
        sourceOrigin: "legacy-source",
        allowUnsignedLegacy: true,
      });
      expect(importedLegacy.trustStatus).toBe("UNVERIFIED_LEGACY");
      expect(importedLegacy.signatureVerified).toBe(false);
    } finally {
      rt.close();
    }
  });
});
