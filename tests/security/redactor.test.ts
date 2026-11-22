import { describe, expect, it } from "vitest";
import { redactText, redactValue, sanitizeEnvironment } from "../../src/modules/security/index.js";

// All test fixtures below are strictly synthetic/artificial and do not represent real credentials.
const ARTIFICIAL_RSA_PEM = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEA0FAKEKEYDATA111111111111111111111111111111111111",
  "2222222222222222222222222222222222222222222222222222222222222222",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

const ARTIFICIAL_OPENSSH_PEM = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz",
  "c2gtZWQyNTUxOQAAACBFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE=",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\r\n");

const ARTIFICIAL_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0LXVzZXIiLCJyb2xlIjoiYWRtaW4ifQ.FakeSig_1234567890abcdef";

describe("Redactor and EnvSanitizer — PEM private keys, standalone JWTs and non-regression", () => {
  it("redacts multiline RSA, EC, and OpenSSH PEM private key blocks completely", () => {
    const stdout = `Loaded config:\n${ARTIFICIAL_RSA_PEM}\nDone loading.`;
    const redacted = redactText(stdout);

    expect(redacted).toContain("Loaded config:");
    expect(redacted).toContain("Done loading.");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(redacted).not.toContain("FAKEKEYDATA");

    const sshRedacted = redactText(`Key:\r\n${ARTIFICIAL_OPENSSH_PEM}\r\nEnd`);
    expect(sshRedacted).not.toContain("OPENSSH PRIVATE KEY");
    expect(sshRedacted).not.toContain("b3BlbnNza");
    expect(sshRedacted).toContain("[REDACTED]");
  });

  it("redacts truncated PEM private key blocks clipped by stdout/stderr limits", () => {
    const clipped =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...[TRUNCATED]";
    const redacted = redactText(clipped);
    expect(redacted).not.toContain("MIIEvQIBADANBgkqhkiG9w0");
    expect(redacted).toContain("[REDACTED]");
  });

  it("redacts standalone JWTs across plain strings, errors and nested objects", () => {
    const raw = `Auth failed for session ${ARTIFICIAL_JWT} during request`;
    const redacted = redactText(raw);

    expect(redacted).toBe("Auth failed for session [REDACTED] during request");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");

    const nested = redactValue({
      status: "failed",
      payload: {
        headerValue: ARTIFICIAL_JWT,
        pemBlock: ARTIFICIAL_RSA_PEM,
        url: "https://alice:SuperSecretPass99@git.example.com/repo.git",
        items: ["ok", `Bearer ${ARTIFICIAL_JWT}`],
      },
    }) as {
      status: string;
      payload: { headerValue: string; pemBlock: string; url: string; items: string[] };
    };

    expect(nested.status).toBe("failed");
    expect(nested.payload.headerValue).toBe("[REDACTED]");
    expect(nested.payload.pemBlock).toBe("[REDACTED]");
    expect(nested.payload.url).toBe("https://alice:[REDACTED]@git.example.com/repo.git");
    expect(nested.payload.items).toEqual(["ok", "[REDACTED]"]);
  });

  it("does NOT produce false positives on normal code, dotted paths, versions or public certificates", () => {
    const benignSamples = [
      "import { SynapseRuntime } from './runtime/runtime.js';",
      "Version 0.3.0 released on 2026-11-22 with commit abc1234",
      "Files: src/modules/security/policy-engine.ts and tests/unit/storage.test.ts",
      "host.sub.example.com and app.config.schema.v1",
      "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----",
    ];

    for (const sample of benignSamples) {
      expect(redactText(sample)).toBe(sample);
    }
  });

  it("strips environment variables whose values contain PEM private keys or standalone JWTs even with innocuous names", () => {
    const sanitized = sanitizeEnvironment({
      PATH: "/usr/bin",
      SAFE_SETTING: "enabled",
      INNOCUOUS_CERT_VAR: ARTIFICIAL_RSA_PEM,
      INNOCUOUS_SESSION_VAR: ARTIFICIAL_JWT,
      GEMINI_API_KEY: "AIzaSyFAKEFAKEFAKEFAKEFAKEFAKE1234",
    });

    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.SAFE_SETTING).toBe("enabled");
    expect(sanitized.INNOCUOUS_CERT_VAR).toBeUndefined();
    expect(sanitized.INNOCUOUS_SESSION_VAR).toBeUndefined();
    expect(sanitized.GEMINI_API_KEY).toBeUndefined();
  });
});
