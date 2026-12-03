import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PolicyDeniedError, ResourceLimitError } from "../../src/kernel/errors.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];
function createTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "synapse-s4-sec-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Security — Stage 4 Autonomy Governance, Resource Limits, Redaction & Local API Auth", () => {
  it("blocks unauthorized API access, enforces OBSERVE/Resource limits/no-paid-fallback, and redacts secrets in notifications", async () => {
    const ws = createTempDir();
    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      overrides: { logging: { level: "silent", pretty: false } },
    });
    const server = new LocalApiServer({ runtime, port: 0 });

    try {
      const started = await server.start();

      // 1. Unauthenticated requests to Stage 4 endpoints rejected (401)
      const unauth1 = await fetch(`${started.url}/api/autonomy/status`);
      expect(unauth1.status).toBe(401);
      const unauth2 = await fetch(`${started.url}/api/radar/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauth2.status).toBe(401);

      // 2. OBSERVE mode strictly blocks EXECUTE_WORKSPACE_MUTATION
      expect(() =>
        runtime.autonomyGovernance.assertAllowed("OBSERVE", "EXECUTE_WORKSPACE_MUTATION"),
      ).toThrow(PolicyDeniedError);

      // 3. ResourceManager enforces paid-provider block, download byte cap, and concurrent job cap
      expect(() =>
        runtime.resourceManager.assertProviderAllowed({
          providerId: "gemini",
          isPaidOrCloud: true,
        }),
      ).toThrow(ResourceLimitError);

      runtime.resourceManager.updateLimits({
        maxDownloadBytes: 1024,
        maxConcurrentJobs: 1,
      });
      expect(() => runtime.resourceManager.assertDownloadSizeAllowed(4096)).toThrow(
        ResourceLimitError,
      );

      const release1 = runtime.resourceManager.acquireJobSlot();
      try {
        expect(() => runtime.resourceManager.acquireJobSlot()).toThrow(ResourceLimitError);
      } finally {
        release1();
      }

      // 4. Redaction in Notification Center prevents secret leakage
      const leaked = runtime.notificationCenter.notify({
        kind: "EXECUTION_FAILED",
        priority: "HIGH",
        title: "Auth failure with Bearer sk-secret-token-999999999999",
        message: "Header contained api_key=AIzaSyDummySecretValue1234567890",
      });
      expect(leaked?.title).not.toContain("sk-secret-token-999999999999");
      expect(leaked?.message).not.toContain("AIzaSyDummySecretValue1234567890");
    } finally {
      await server.close();
      runtime.close();
    }
  });
});
