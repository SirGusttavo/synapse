import { execFileSync } from "node:child_process";
import { ValidationError, VaultError } from "../../kernel/errors.js";
import type {
  CredentialMetadataRecord,
  CredentialVaultBackendId,
  CredentialVaultStatus,
} from "../../kernel/stage3-types.js";
import type { ICredentialMetadataRepository } from "../../storage/index.js";
import { redactText } from "./redactor.js";

const CREDENTIAL_KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,96}$/;
const TARGET_PREFIX = "synapse:cred:";

export const RESERVED_INTERNAL_CREDENTIAL_PREFIXES: readonly string[] = [
  "handoff.ed25519.",
  "handoff.truststore.",
];

export function isReservedInternalCredentialKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return RESERVED_INTERNAL_CREDENTIAL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export interface ICredentialVaultBackend {
  readonly id: CredentialVaultBackendId;
  isAvailable(): boolean;
  unavailableReason(): string | null;
  setSecret(targetName: string, secret: string): void;
  getSecret(targetName: string): string | null;
  deleteSecret(targetName: string): boolean;
}

const WIN32_CREDMAN_CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class SynapseCredMan {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr buffer);

  public static void Write(string target, string secret) {
    byte[] bytes = Encoding.UTF8.GetBytes(secret);
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL();
      cred.Type = 1; // CRED_TYPE_GENERIC
      cred.TargetName = target;
      cred.UserName = "synapse";
      cred.CredentialBlobSize = (uint)bytes.Length;
      cred.CredentialBlob = blob;
      cred.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE (DPAPI user-scoped)
      if (!CredWrite(ref cred, 0)) {
        throw new InvalidOperationException("CredWrite failed with Win32 error " + Marshal.GetLastWin32Error());
      }
    } finally {
      Marshal.FreeHGlobal(blob);
    }
  }

  public static string Read(string target) {
    IntPtr ptr = IntPtr.Zero;
    if (!CredRead(target, 1, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return null; // ERROR_NOT_FOUND
      throw new InvalidOperationException("CredRead failed with Win32 error " + err);
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return "";
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      return Encoding.UTF8.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static bool Delete(string target) {
    if (!CredDelete(target, 1, 0)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return false; // ERROR_NOT_FOUND
      throw new InvalidOperationException("CredDelete failed with Win32 error " + err);
    }
    return true;
  }
}
`;

let cachedPowerShellExecutable: string | null | undefined;

function detectPowerShellExecutable(): string | null {
  if (cachedPowerShellExecutable !== undefined) {
    return cachedPowerShellExecutable;
  }
  for (const candidate of ["pwsh.exe", "powershell.exe"]) {
    try {
      execFileSync(
        candidate,
        ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"],
        {
          stdio: "ignore",
          windowsHide: true,
          timeout: 4_000,
        },
      );
      cachedPowerShellExecutable = candidate;
      return candidate;
    } catch {
      // Try next executable
    }
  }
  cachedPowerShellExecutable = null;
  return null;
}

/**
 * Native Windows Credential Manager backend using Win32 advapi32.dll via PowerShell.
 * Secrets are transmitted exclusively over STDIN (never CLI arguments, env vars, or temp files)
 * and stored protected by Windows DPAPI inside the user's Credential Manager vault.
 */
export class WindowsCredentialManagerBackend implements ICredentialVaultBackend {
  public readonly id: CredentialVaultBackendId = "windows-credential-manager";
  private readonly explicitExecutable: string | null | undefined;

  constructor(executable?: string | null) {
    this.explicitExecutable = executable;
  }

  private resolveExecutable(): string | null {
    if (this.explicitExecutable !== undefined) {
      return this.explicitExecutable;
    }
    if (process.platform !== "win32") {
      return null;
    }
    return detectPowerShellExecutable();
  }

  public isAvailable(): boolean {
    return process.platform === "win32" && this.resolveExecutable() !== null;
  }

  public unavailableReason(): string | null {
    if (process.platform !== "win32") {
      return "Windows Credential Manager is only available on win32";
    }
    if (!this.resolveExecutable()) {
      return "No PowerShell runtime available to access Windows Credential Manager";
    }
    return null;
  }

  private runBridge(payload: {
    action: "write" | "read" | "delete";
    target: string;
    secret?: string;
  }): string {
    const executable = this.resolveExecutable();
    if (!executable) {
      throw new VaultError("Windows Credential Manager backend is unavailable");
    }

    const script = [
      "$ErrorActionPreference = 'Stop'",
      "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      `$raw = [Console]::In.ReadToEnd()`,
      `$req = $raw | ConvertFrom-Json`,
      `if (-not ([System.Management.Automation.PSTypeName]'SynapseCredMan').Type) { Add-Type -TypeDefinition @'\n${WIN32_CREDMAN_CSHARP}\n'@ }`,
      `if ($req.action -eq 'write') { [SynapseCredMan]::Write($req.target, $req.secret); Write-Output 'OK' }`,
      `elseif ($req.action -eq 'read') { $v = [SynapseCredMan]::Read($req.target); if ($null -eq $v) { Write-Output '__SYNAPSE_NULL__' } else { Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($v))) } }`,
      `elseif ($req.action -eq 'delete') { $d = [SynapseCredMan]::Delete($req.target); if ($d) { Write-Output 'DELETED' } else { Write-Output 'NOT_FOUND' } }`,
    ].join("\n");

    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      return execFileSync(
        executable,
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          input: JSON.stringify(payload),
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
        },
      ).trim();
    } catch (error) {
      throw new VaultError(
        `Windows Credential Manager operation '${payload.action}' failed: ${redactText(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  public setSecret(targetName: string, secret: string): void {
    this.runBridge({ action: "write", target: targetName, secret });
  }

  public getSecret(targetName: string): string | null {
    const out = this.runBridge({ action: "read", target: targetName });
    if (out === "__SYNAPSE_NULL__" || out.length === 0) {
      return null;
    }
    return Buffer.from(out, "base64").toString("utf8");
  }

  public deleteSecret(targetName: string): boolean {
    const out = this.runBridge({ action: "delete", target: targetName });
    return out === "DELETED";
  }
}

/**
 * Fail-closed backend used when no OS-protected credential store is available.
 * Never writes plaintext files and never improvises custom encryption.
 */
export class UnavailableCredentialBackend implements ICredentialVaultBackend {
  public readonly id: CredentialVaultBackendId = "unavailable";
  private readonly reasonText: string;

  constructor(reason: string) {
    this.reasonText = reason;
  }

  public isAvailable(): boolean {
    return false;
  }

  public unavailableReason(): string {
    return this.reasonText;
  }

  public setSecret(): void {
    throw new VaultError(`Secure OS credential vault is unavailable: ${this.reasonText}`);
  }

  public getSecret(): string | null {
    throw new VaultError(`Secure OS credential vault is unavailable: ${this.reasonText}`);
  }

  public deleteSecret(): boolean {
    throw new VaultError(`Secure OS credential vault is unavailable: ${this.reasonText}`);
  }
}

export function createDefaultOsCredentialBackend(): ICredentialVaultBackend {
  if (process.platform === "win32") {
    const winBackend = new WindowsCredentialManagerBackend();
    if (winBackend.isAvailable()) {
      return winBackend;
    }
    return new UnavailableCredentialBackend(
      winBackend.unavailableReason() ?? "Windows Credential Manager unavailable",
    );
  }

  return new UnavailableCredentialBackend(
    `No verified OS-protected credential store configured for platform '${process.platform}'. Refusing insecure plaintext fallback.`,
  );
}

export interface SaveCredentialInput {
  key: string;
  secret: string;
  providerId?: string | null;
  label?: string;
}

export interface CredentialVaultOptions {
  backend?: ICredentialVaultBackend;
  metadataRepository: ICredentialMetadataRepository;
}

/**
 * Secure credential vault delegating secret storage strictly to OS-protected stores.
 * SQLite stores ONLY metadata (key, providerId, label, backend, timestamps);
 * secret values are never written to SQLite, logs, error messages, or UI payloads.
 */
export class CredentialVault {
  private readonly backend: ICredentialVaultBackend;
  private readonly metadataRepository: ICredentialMetadataRepository;

  constructor(options: CredentialVaultOptions) {
    this.backend = options.backend ?? createDefaultOsCredentialBackend();
    this.metadataRepository = options.metadataRepository;
  }

  public getStatus(): CredentialVaultStatus {
    const available = this.backend.isAvailable();
    return {
      available,
      backend: available ? this.backend.id : "unavailable",
      platform: process.platform,
      reason: available ? null : this.backend.unavailableReason(),
    };
  }

  private assertValidKey(key: string): string {
    const trimmed = key.trim();
    if (!CREDENTIAL_KEY_PATTERN.test(trimmed)) {
      throw new ValidationError("Credential key must match /^[a-zA-Z0-9._:-]{1,96}$/", {
        details: { key: redactText(trimmed) },
      });
    }
    return trimmed;
  }

  private targetName(key: string): string {
    return `${TARGET_PREFIX}${key}`;
  }

  public setCredential(input: SaveCredentialInput): CredentialMetadataRecord {
    const key = this.assertValidKey(input.key);
    if (typeof input.secret !== "string" || input.secret.trim().length === 0) {
      throw new ValidationError("Credential secret value must be a non-empty string");
    }
    if (!this.backend.isAvailable()) {
      throw new VaultError(
        `OS Credential Vault unavailable: ${this.backend.unavailableReason() ?? "unsupported platform"}`,
      );
    }

    try {
      this.backend.setSecret(this.targetName(key), input.secret);
    } catch (error) {
      throw new VaultError(`Failed to store credential '${key}' in OS vault`, {
        details: { key, backend: this.backend.id },
        cause: error instanceof Error ? new Error(redactText(error.message)) : undefined,
      });
    }

    const now = new Date().toISOString();
    const existing = this.metadataRepository.findByKey(key);
    const record: CredentialMetadataRecord = {
      key,
      providerId: input.providerId ?? existing?.providerId ?? null,
      label: redactText((input.label ?? existing?.label ?? key).trim()),
      backend: this.backend.id,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.metadataRepository.upsert(record);
    return record;
  }

  /**
   * Internal runtime accessor for authorized modules (e.g. ProviderManager).
   * Never expose this method's return value in HTTP API responses, config dumps, or logs.
   */
  public resolveSecret(key: string): string | null {
    const validKey = this.assertValidKey(key);
    if (!this.backend.isAvailable()) {
      return null;
    }
    try {
      return this.backend.getSecret(this.targetName(validKey));
    } catch (error) {
      throw new VaultError(`Failed to read credential '${validKey}' from OS vault`, {
        details: { key: validKey, backend: this.backend.id },
        cause: error instanceof Error ? new Error(redactText(error.message)) : undefined,
      });
    }
  }

  public listCredentials(): CredentialMetadataRecord[] {
    return this.metadataRepository.list();
  }

  public hasCredential(key: string): boolean {
    const validKey = this.assertValidKey(key);
    return this.metadataRepository.findByKey(validKey) !== null;
  }

  public deleteCredential(key: string): boolean {
    const validKey = this.assertValidKey(key);
    let backendDeleted = false;
    if (this.backend.isAvailable()) {
      try {
        backendDeleted = this.backend.deleteSecret(this.targetName(validKey));
      } catch (error) {
        throw new VaultError(`Failed to delete credential '${validKey}' from OS vault`, {
          details: { key: validKey, backend: this.backend.id },
          cause: error instanceof Error ? new Error(redactText(error.message)) : undefined,
        });
      }
    }
    const metaDeleted = this.metadataRepository.delete(validKey);
    return backendDeleted || metaDeleted;
  }
}
