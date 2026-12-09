import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import type { ICredentialVaultBackend } from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "synapse-api-sec-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function rawHttpRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Security — Local API Boundary (Auth, CSRF, Origin, Host Rebinding, Zero Secret Exposure)", () => {
  it("blocks unauthenticated calls, forged Host headers, cross-origin requests, missing CSRF, and never exposes vault secrets", async () => {
    const ws = createTempDir("synapse-sec-api-");
    const secretMap = new Map<string, string>();
    const mockBackend: ICredentialVaultBackend = {
      id: "windows-credential-manager",
      isAvailable: () => true,
      unavailableReason: () => null,
      setSecret: (k, v) => {
        secretMap.set(k, v);
      },
      getSecret: (k) => secretMap.get(k) ?? null,
      deleteSecret: (k) => secretMap.delete(k),
    };

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      credentialVaultBackend: mockBackend,
      overrides: { logging: { level: "silent", pretty: false } },
    });

    const api = new LocalApiServer({
      runtime,
      port: 0,
      resolveUiAsset: (pathname, csrf) =>
        pathname === "/"
          ? { contentType: "text/html", body: `<meta name="csrf" content="${csrf}">`, isHtml: true }
          : null,
    });
    const { port } = await api.start();

    try {
      // 1. Unauthenticated API request -> 401
      const unauth = await rawHttpRequest(port, { path: "/api/overview" });
      expect(unauth.status).toBe(401);

      // 2. DNS rebinding forged Host header -> 403
      const forgedHost = await rawHttpRequest(port, {
        path: "/api/overview",
        headers: {
          Host: "evil.attacker.example",
          Authorization: `Bearer ${api.security.sessionToken}`,
        },
      });
      expect(forgedHost.status).toBe(403);

      // 3. Cross-origin Origin header -> 403
      const crossOrigin = await rawHttpRequest(port, {
        path: "/api/overview",
        headers: {
          Origin: "https://evil.attacker.example",
          Authorization: `Bearer ${api.security.sessionToken}`,
        },
      });
      expect(crossOrigin.status).toBe(403);

      // 4. Unauthenticated GET / MUST return 401 with ZERO session cookie or CSRF disclosure (P0-1)
      const unauthRoot = await rawHttpRequest(port, { path: "/" });
      expect(unauthRoot.status).toBe(401);
      expect(unauthRoot.headers["set-cookie"]).toBeUndefined();
      expect(unauthRoot.body).not.toContain(api.security.csrfToken);
      expect(unauthRoot.body).not.toContain(api.security.sessionToken);

      // 4b. Single-use bootstrap token exchange sets HttpOnly SameSite=Strict cookie once and rejects replay
      const bootstrapToken = api.security.issueBootstrapToken();
      const exchange = await rawHttpRequest(port, {
        path: `/auth/exchange?token=${encodeURIComponent(bootstrapToken)}`,
      });
      expect(exchange.status).toBe(302);
      const setCookie = exchange.headers["set-cookie"]?.[0] ?? "";
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const cookiePair = setCookie.split(";")[0] ?? "";

      const replayExchange = await rawHttpRequest(port, {
        path: `/auth/exchange?token=${encodeURIComponent(bootstrapToken)}`,
      });
      expect(replayExchange.status).toBe(401);

      // Authenticated GET / returns 200 with CSRF token
      const uiRoot = await rawHttpRequest(port, {
        path: "/",
        headers: { Cookie: cookiePair },
      });
      expect(uiRoot.status).toBe(200);
      expect(uiRoot.body).toContain(api.security.csrfToken);

      const cookieGet = await rawHttpRequest(port, {
        path: "/api/overview",
        headers: { Cookie: cookiePair },
      });
      expect(cookieGet.status).toBe(200);

      const cookiePostNoCsrf = await rawHttpRequest(port, {
        method: "POST",
        path: "/api/vault/credentials",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ key: "test-key", secret: "sk-super-secret-value-12345678" }),
      });
      expect(cookiePostNoCsrf.status).toBe(403);

      // 5. Cookie + valid X-Synapse-CSRF stores secret in vault, and API NEVER leaks secret back
      const superSecret = "sk-ant-topsecret-never-return-9876543210";
      const cookiePostValid = await rawHttpRequest(port, {
        method: "POST",
        path: "/api/vault/credentials",
        headers: {
          Cookie: cookiePair,
          "X-Synapse-CSRF": api.security.csrfToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          key: "vault-secret-test",
          secret: superSecret,
          label: "Vault Test",
        }),
      });
      expect(cookiePostValid.status).toBe(201);
      expect(cookiePostValid.body).not.toContain(superSecret);

      const credsGet = await rawHttpRequest(port, {
        path: "/api/vault/credentials",
        headers: { Cookie: cookiePair },
      });
      expect(credsGet.status).toBe(200);
      expect(credsGet.body).toContain("vault-secret-test");
      expect(credsGet.body).not.toContain(superSecret);

      const settingsGet = await rawHttpRequest(port, {
        path: "/api/settings",
        headers: { Cookie: cookiePair },
      });
      expect(settingsGet.status).toBe(200);
      expect(settingsGet.body).not.toContain(superSecret);
    } finally {
      await api.close();
      runtime.close();
    }
  });
});
