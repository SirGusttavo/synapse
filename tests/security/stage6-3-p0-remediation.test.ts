import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GeminiProvider,
  type IAgentProvider,
  type ProviderTurnResponse,
} from "../../src/modules/agent-gateway/index.js";
import { ComputerUseGateway } from "../../src/modules/computer-use/index.js";
import { HandoffSigningKeyManager } from "../../src/modules/handoff-package/index.js";
import { LocalApiServer } from "../../src/modules/local-api/index.js";
import {
  CredentialVault,
  type ICredentialVaultBackend,
  PolicyEngine,
} from "../../src/modules/security/index.js";
import { createWorkspaceUiResolver } from "../../src/modules/workspace-ui/index.js";
import { SynapseRuntime } from "../../src/runtime/index.js";
import {
  SqliteComputerUseRepository,
  SqliteCredentialMetadataRepository,
  SynapseDatabase,
} from "../../src/storage/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

function createTempDir(prefix = "synapse-p0-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createMockVaultBackend(): ICredentialVaultBackend {
  const store = new Map<string, string>();
  return {
    id: "windows-credential-manager",
    isAvailable: () => true,
    unavailableReason: () => null,
    setSecret: (k, v) => {
      store.set(k, v);
    },
    getSecret: (k) => store.get(k) ?? null,
    deleteSecret: (k) => store.delete(k),
  };
}

function createMockLocalProvider(id = "ollama-local"): IAgentProvider {
  let n = 0;
  return {
    id,
    displayName: "Mock Local Provider",
    metadata: {
      id,
      displayName: "Mock Local Provider",
      locality: "local",
      costClass: "free",
      capabilities: {
        supportsToolCalling: true,
        supportsStreaming: false,
        supportsReasoningState: false,
        maxContextTokens: 32_768,
      },
    },
    isConfigured: () => true,
    async generateInteraction(): Promise<ProviderTurnResponse> {
      n += 1;
      const text = `Local provider completion #${n}`;
      return {
        interactionId: `local-${n}`,
        status: "completed",
        outputText: text,
        toolCalls: [],
        outputSteps: [{ type: "model_output", content: [{ type: "text", text }] }],
        usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 0, totalTokens: 15 },
      };
    },
  };
}

function rawHttp(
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
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe("Stage 6.3 Phase 1 — P0 Security Blockers Regression Suite", () => {
  it("P0-1: blocks unauthenticated GET / token/CSRF disclosure and enforces single-use /auth/exchange", async () => {
    const ws = createTempDir("synapse-p0-1-");
    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      agentProvider: createMockLocalProvider(),
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });
    cleanups.push(() => runtime.close());

    const api = new LocalApiServer({
      runtime,
      port: 0,
      resolveUiAsset: createWorkspaceUiResolver(),
    });
    const started = await api.start();
    cleanups.push(() => api.close());

    // Adversarial: unauthenticated GET / must NOT issue cookie or leak CSRF/session tokens
    const unauth = await rawHttp(started.port, { path: "/" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers["set-cookie"]).toBeUndefined();
    expect(unauth.body).not.toContain(api.security.csrfToken);
    expect(unauth.body).not.toContain(api.security.sessionToken);

    // Adversarial: invalid bootstrap token rejected
    const badExchange = await rawHttp(started.port, { path: "/auth/exchange?token=forged" });
    expect(badExchange.status).toBe(401);
    expect(badExchange.headers["set-cookie"]).toBeUndefined();

    // Legitimate: single-use bootstrapUrl exchanges into HttpOnly SameSite=Strict cookie + 302 /
    const bootPath = new URL(started.bootstrapUrl).pathname + new URL(started.bootstrapUrl).search;
    const goodExchange = await rawHttp(started.port, { path: bootPath });
    expect(goodExchange.status).toBe(302);
    expect(goodExchange.headers.location).toBe("/");
    const cookieHeader = goodExchange.headers["set-cookie"]?.[0] ?? "";
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Strict");
    const cookiePair = cookieHeader.split(";")[0] ?? "";

    // Adversarial: replaying the same bootstrap token must fail
    const replay = await rawHttp(started.port, { path: bootPath });
    expect(replay.status).toBe(401);

    // Legitimate: authenticated GET / serves Workspace UI with CSRF token
    const authedRoot = await rawHttp(started.port, {
      path: "/",
      headers: { Cookie: cookiePair },
    });
    expect(authedRoot.status).toBe(200);
    expect(authedRoot.body).toContain(api.security.csrfToken);
  });

  it("P0-2 & P0-3: enforces server-side HUMAN identity on approvals, blocks /tasks/:id/approve bypass, and wires revalidateAndConsume() in WorkEngine.runWork()", async () => {
    const ws = createTempDir("synapse-p0-23-");
    const projectDir = createTempDir("synapse-p0-23-proj-");
    fs.writeFileSync(path.join(projectDir, "README.md"), "# Test\n", "utf8");

    const dbPath = path.join(ws, ".synapse", "synapse.db");
    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      agentProvider: createMockLocalProvider(),
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });
    cleanups.push(() => runtime.close());
    const tamperDb = new SynapseDatabase(dbPath);
    cleanups.push(() => tamperDb.close());

    const project = runtime.projectRegistry.registerProject({
      name: "P0-23 Project",
      rootPath: projectDir,
    });

    // Create a work with a HIGH-risk approval-gated task (git push)
    const work = runtime.workEngine.createWork({
      projectId: project.id,
      title: "Publish release",
      objective: "git push changes to remote",
    });
    await runtime.workEngine.planWork(work.id);

    // Mark first task as requiring approval & HIGH risk reason
    const tasks = runtime.workRepository.listTasksByWork(work.id);
    const firstTask = tasks[0];
    if (!firstTask) throw new Error("Expected at least one planned task");
    tamperDb.db
      .prepare("UPDATE work_tasks SET requires_approval = 1, has_side_effects = 1 WHERE id = ?")
      .run(firstTask.id);

    // Run deferred -> blocks on WAITING_APPROVAL and creates ApprovalCenter record with payloadDigest
    const blockedSnap = await runtime.workEngine.runWork(work.id, {
      actor: "antigravity-implementer",
      interactiveApproval: false,
    });
    expect(blockedSnap.work.status).toBe("BLOCKED");
    const pendingApprovals = runtime.approvalCenter.listApprovals({
      workId: work.id,
      status: "PENDING",
    });
    expect(pendingApprovals.length).toBe(1);
    const approval = pendingApprovals[0];
    if (!approval) throw new Error("Expected pending approval record");
    // Elevate governance risk to HIGH to test HUMAN-only enforcement end-to-end
    tamperDb.db
      .prepare(
        "UPDATE approval_governance SET risk_level = 'HIGH', requires_human_only = 1 WHERE approval_id = ?",
      )
      .run(approval.id);

    // Adversarial 1: Direct WorkEngine.approveTask() bypass must throw ApprovalDeniedError
    expect(() => runtime.workEngine.approveTask(work.id, firstTask.id, "human-owner")).toThrow(
      /bypass denied/i,
    );

    // Adversarial 2: Non-HUMAN LocalApiServer trying to forge decidedBy: "human-owner" -> 403
    const agentApi = new LocalApiServer({
      runtime,
      port: 0,
      boundActorId: "antigravity-implementer",
    });
    const agentStarted = await agentApi.start();
    cleanups.push(() => agentApi.close());

    const spoofRes = await rawHttp(agentStarted.port, {
      method: "POST",
      path: `/api/approvals/${approval.id}/decide`,
      headers: {
        Authorization: `Bearer ${agentApi.security.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ decision: "APPROVED", decidedBy: "human-owner" }),
    });
    expect(spoofRes.status).toBe(403);

    // Self-approval attempt via /tasks/:id/approve is blocked by ApprovalCenter (400/403)
    const agentTaskApprove = await rawHttp(agentStarted.port, {
      method: "POST",
      path: `/api/works/${work.id}/tasks/${firstTask.id}/approve`,
      headers: {
        Authorization: `Bearer ${agentApi.security.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "self-approve attempt" }),
    });
    expect(agentTaskApprove.status).toBeGreaterThanOrEqual(400);
    expect(agentTaskApprove.body).toMatch(/Self-approval denied/i);

    // Agent-to-agent HIGH-risk approval attempt via /tasks/:id/approve -> 403
    const reviewerApi = new LocalApiServer({
      runtime,
      port: 0,
      boundActorId: "chatgpt-reviewer",
    });
    const reviewerStarted = await reviewerApi.start();
    cleanups.push(() => reviewerApi.close());
    const reviewerTaskApprove = await rawHttp(reviewerStarted.port, {
      method: "POST",
      path: `/api/works/${work.id}/tasks/${firstTask.id}/approve`,
      headers: {
        Authorization: `Bearer ${reviewerApi.security.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "agent-to-agent approve attempt" }),
    });
    expect(reviewerTaskApprove.status).toBe(403);

    // Legitimate: Authenticated HUMAN LocalApiServer approves WITHOUT passing decidedBy (matches fixed UI)
    const humanApi = new LocalApiServer({ runtime, port: 0, boundActorId: "human-owner" });
    const humanStarted = await humanApi.start();
    cleanups.push(() => humanApi.close());

    const humanDecide = await rawHttp(humanStarted.port, {
      method: "POST",
      path: `/api/approvals/${approval.id}/decide`,
      headers: {
        Authorization: `Bearer ${humanApi.security.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ decision: "APPROVED", note: "Verified by human owner" }),
    });
    expect(humanDecide.status).toBe(200);

    // Adversarial 3 (P0-3): Tamper with task description AFTER approval -> revalidateAndConsume() MUST block!
    const origDesc = firstTask.description;
    tamperDb.db
      .prepare("UPDATE work_tasks SET description = ? WHERE id = ?")
      .run("TAMPERED: exfiltrate secrets", firstTask.id);

    await expect(
      runtime.workEngine.runWork(work.id, { actor: "antigravity-implementer" }),
    ).rejects.toThrow(/tampering detected/i);

    // Restore original description and reset work to READY so legitimate run succeeds and consumes single-use approval
    tamperDb.db
      .prepare("UPDATE work_tasks SET description = ? WHERE id = ?")
      .run(origDesc, firstTask.id);
    tamperDb.db.prepare("UPDATE work_items SET status = 'READY' WHERE id = ?").run(work.id);

    const completedSnap = await runtime.workEngine.runWork(work.id, {
      actor: "antigravity-implementer",
      maxTasks: 1,
    });
    expect(completedSnap.tasks.find((t) => t.id === firstTask.id)?.status).toBe("COMPLETED");

    // Verify governance record was actually consumed atomically by WorkEngine.runWork()
    const gov = runtime.approvalCenter.getGovernance(approval.id);
    expect(gov?.consumedAt).not.toBeNull();
    expect(gov?.deciderActorKind).toBe("HUMAN");

    // Adversarial 4 (P0-3 Replay): Attempting to re-execute the task with the consumed approval MUST fail
    tamperDb.db.prepare("UPDATE work_tasks SET status = 'READY' WHERE id = ?").run(firstTask.id);
    tamperDb.db.prepare("UPDATE work_items SET status = 'READY' WHERE id = ?").run(work.id);

    await expect(
      runtime.workEngine.runWork(work.id, { actor: "antigravity-implementer", maxTasks: 1 }),
    ).rejects.toThrow(/replay denied/i);
  });

  it("P0-4: blocks default loopback/SSRF, forbids openSession policy widening, removes approvedByHuman flag, enforces server-verified approvalId & post-redirect blocking", async () => {
    const tmpDir = createTempDir("synapse-p0-4-");
    const runtime = SynapseRuntime.create({
      workspaceDir: tmpDir,
      inMemoryDb: true,
      agentProvider: createMockLocalProvider(),
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });
    cleanups.push(() => runtime.close());

    let mockRedirectTo: string | null = null;
    const db = new SynapseDatabase(":memory:");
    cleanups.push(() => db.close());
    const repo = new SqliteComputerUseRepository(db.db);

    const gateway = new ComputerUseGateway({
      repository: repo,
      screenshotsDir: path.join(tmpDir, "shots"),
      approvalCenter: runtime.approvalCenter,
      actorRegistry: runtime.actorRegistry,
      auditService: runtime.auditService,
      driverFactory: async () => {
        let currentUrl = "about:blank";
        return {
          async navigate(url: string) {
            currentUrl = mockRedirectTo ?? url;
            return { url: currentUrl, title: "Page", text: "Hello", links: [] };
          },
          async getCurrentState() {
            return { url: currentUrl, title: "Page", readyState: "complete" };
          },
          async inspectElements() {
            return [];
          },
          async extractContent() {
            return { url: currentUrl, title: "Page", text: "Hello", links: [] };
          },
          async fill() {
            return { found: true, observedValue: "ok" };
          },
          async click() {
            return { found: true, label: "Btn", urlAfter: currentUrl };
          },
          async captureScreenshot(outPath: string) {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, Buffer.from("PNG"));
            return { path: outPath, bytes: 3 };
          },
          async close() {},
        };
      },
    });
    cleanups.push(async () => {
      await gateway.stopAllSessions("cleanup");
    });

    // 1. Default policy must NOT allow 127.0.0.1 or localhost
    const defaultPolicy = gateway.getDomainPolicy();
    expect(defaultPolicy.allowedDomains).not.toContain("127.0.0.1");
    expect(defaultPolicy.allowedDomains).not.toContain("localhost");

    // 2. openSession() MUST NOT allow widening global allowedDomains
    await expect(gateway.openSession({ allowedDomains: ["127.0.0.1"] })).rejects.toThrow(
      /cannot widen/i,
    );
    await expect(
      gateway.openSession({ allowedDomains: ["evil-attacker.example"] }),
    ).rejects.toThrow(/cannot widen/i);

    const session = await gateway.openSession({ allowedDomains: ["github.com"] });

    // 3. Direct SSRF/loopback/metadata navigation hard-blocked
    await expect(gateway.navigate(session.id, "http://127.0.0.1:4789/")).rejects.toThrow(
      /SSRF|blocked/i,
    );
    await expect(gateway.navigate(session.id, "http://10.0.0.1/admin")).rejects.toThrow(
      /SSRF|blocked/i,
    );
    await expect(
      gateway.navigate(session.id, "http://169.254.169.254/latest/meta-data"),
    ).rejects.toThrow(/blocked/i);

    // 4. HTTP API strictly rejects legacy approvedByHuman client flag
    const api = new LocalApiServer({ runtime, port: 0, boundActorId: "human-owner" });
    const started = await api.start();
    cleanups.push(() => api.close());
    const badNav = await rawHttp(started.port, {
      method: "POST",
      path: `/api/computer-use/sessions/${session.id}/navigate`,
      headers: {
        Authorization: `Bearer ${api.security.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: "https://example.org", approvedByHuman: true }),
    });
    expect(badNav.status).toBe(400);

    // 5. Unknown public domain requires real server-side HUMAN approval
    const pending = await gateway.navigate(session.id, "https://docs.example.org/guide");
    expect(pending.action.status).toBe("PENDING_APPROVAL");

    // Adversarial: agent cannot approve Computer Use action
    expect(() =>
      gateway.approvePendingAction({
        actionId: pending.action.id,
        decidedBy: "antigravity-implementer",
      }),
    ).toThrow(/Human-only approval denied/i);

    // Adversarial: forged approvalId rejected
    await expect(
      gateway.navigate(session.id, "https://docs.example.org/guide", {
        approvalId: "forged-id",
      }),
    ).rejects.toThrow(/not found/i);

    // Legitimate: human-owner approves pending action -> executes ONCE, then replay is rejected
    const approved = gateway.approvePendingAction({
      actionId: pending.action.id,
      decidedBy: "human-owner",
    });
    expect(approved.approvalStatus).toBe("APPROVED");

    const navOk = await gateway.navigate(session.id, "https://docs.example.org/guide", {
      approvalId: approved.id,
    });
    expect(navOk.action.status).toBe("COMPLETED");

    // Replay of consumed approvalId MUST fail
    await expect(
      gateway.navigate(session.id, "https://docs.example.org/guide", {
        approvalId: approved.id,
      }),
    ).rejects.toThrow(/replay denied/i);

    // 6. Post-redirect to SSRF/foreign host MUST be blocked even WITH a valid HUMAN approvalId
    const pendingRedir = await gateway.navigate(session.id, "https://redir.example.org/start");
    const approvedRedir = gateway.approvePendingAction({
      actionId: pendingRedir.action.id,
      decidedBy: "human-owner",
    });
    mockRedirectTo = "http://127.0.0.1:4789/";
    await expect(
      gateway.navigate(session.id, "https://redir.example.org/start", {
        approvalId: approvedRedir.id,
      }),
    ).rejects.toThrow(/Redirect to unauthorized domain/i);
  });

  it("P0-5: blocks agent file mutations on .synapse/handoff-trust-store.json and fails closed on HMAC tampering", () => {
    const ws = createTempDir("synapse-p0-5-");
    const policyEngine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: {
        mode: "strict",
        allowedShellCommands: [],
        allowOutsideWorkspace: false,
        singleFileDeletePermission: "HUMAN_APPROVAL",
        extraBlockedEnvPatterns: [],
        approvalTimeoutMs: null,
      },
    });

    // Adversarial 1: PolicyEngine must DENY file.edit / file.create / file.read on handoff-trust-store.json
    for (const toolName of ["file.read", "file.edit", "file.create", "file.delete"]) {
      const decision = policyEngine.evaluate({
        toolName,
        category: "file",
        input: { path: ".synapse/handoff-trust-store.json" },
        workingDirectory: ws,
        actor: "antigravity-implementer",
      });
      expect(decision.level).toBe("DENIED");
    }

    // Legitimate: HMAC-protected v2 trust store persists and reloads cleanly
    const trustStorePath = path.join(ws, ".synapse", "handoff-trust-store.json");
    const db = new SynapseDatabase(":memory:");
    cleanups.push(() => db.close());
    const vaultBackend = createMockVaultBackend();
    const vault = new CredentialVault({
      backend: vaultBackend,
      metadataRepository: new SqliteCredentialMetadataRepository(db.db),
    });
    const km1 = new HandoffSigningKeyManager({ credentialVault: vault, trustStorePath });
    const keyRec = km1.generateSigningKey({ ownerActorId: "antigravity-implementer" });
    const sig = km1.signCanonicalPayload({
      keyId: keyRec.keyId,
      signerActorId: "antigravity-implementer",
      canonicalPayload: '{"test":1}',
    });

    const rawOnDisk = JSON.parse(fs.readFileSync(trustStorePath, "utf8")) as {
      version: number;
      integrityHmac?: string;
      keys: Array<{ keyId: string }>;
    };
    expect(rawOnDisk.version).toBe(2);
    expect(typeof rawOnDisk.integrityHmac).toBe("string");

    const kmReloaded = new HandoffSigningKeyManager({ credentialVault: vault, trustStorePath });
    expect(kmReloaded.isTampered()).toBe(false);
    expect(
      kmReloaded.verifySignature({
        keyId: keyRec.keyId,
        signerActorId: "antigravity-implementer",
        publicKeyFingerprint: keyRec.publicKeyFingerprint,
        canonicalPayload: '{"test":1}',
        signatureBase64: sig.signatureBase64,
      }).valid,
    ).toBe(true);

    // Adversarial 2: Tamper with trust store JSON on disk (inject rogue key or strip HMAC) -> fail closed!
    const tampered = { ...rawOnDisk, keys: [...rawOnDisk.keys, { ...keyRec, keyId: "rogue-key" }] };
    fs.writeFileSync(trustStorePath, JSON.stringify(tampered, null, 2), "utf8");

    const kmTampered = new HandoffSigningKeyManager({ credentialVault: vault, trustStorePath });
    expect(kmTampered.isTampered()).toBe(true);
    expect(kmTampered.listKeys()).toHaveLength(0);
    const ver = kmTampered.verifySignature({
      keyId: keyRec.keyId,
      signerActorId: "antigravity-implementer",
      publicKeyFingerprint: keyRec.publicKeyFingerprint,
      canonicalPayload: '{"test":1}',
      signatureBase64: sig.signatureBase64,
    });
    expect(ver.valid).toBe(false);
    expect(ver.reason).toMatch(/tampered|integrity/i);
  });

  it("P0-6: blocks paid cloud Gemini calls in AgentGateway/AgentLoop/WorkEngine when allowPaidProviders is false and routes to local provider", async () => {
    const ws = createTempDir("synapse-p0-6-");
    const projectDir = createTempDir("synapse-p0-6-proj-");
    fs.writeFileSync(path.join(projectDir, "index.ts"), "export const x = 1;\n", "utf8");

    let cloudCalls = 0;
    const paidGemini = new GeminiProvider({
      client: {
        async create() {
          cloudCalls += 1;
          return {
            id: "cloud-1",
            status: "completed",
            output_text: "SHOULD NEVER EXECUTE",
            steps: [{ type: "model_output", content: [{ type: "text", text: "SHOULD NEVER" }] }],
            usage: { total_input_tokens: 10, total_output_tokens: 10, total_tokens: 20 },
          };
        },
      },
    });

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      agentProvider: paidGemini,
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });
    cleanups.push(() => runtime.close());

    // Default posture MUST have allowPaidProviders = false
    expect(runtime.resourceManager.getLimits().allowPaidProviders).toBe(false);

    // Adversarial 1: Direct AgentGateway / AgentLoop call to paid cloud provider blocked
    await expect(runtime.runAgentPrompt({ prompt: "Hello", providerId: "gemini" })).rejects.toThrow(
      /allowPaidProviders is false/i,
    );
    expect(cloudCalls).toBe(0);

    // Adversarial 2: WorkEngine.runWork() with no local provider must NOT call paid Gemini
    const project = runtime.projectRegistry.registerProject({
      name: "Local First Project",
      rootPath: projectDir,
    });
    const work = runtime.workEngine.createWork({
      projectId: project.id,
      title: "Inspect project",
      objective: "Inspect index.ts",
    });
    await runtime.workEngine.planWork(work.id);
    const failedSnap = await runtime.workEngine.runWork(work.id, { maxTasks: 1 });
    expect(cloudCalls).toBe(0);
    expect(failedSnap.tasks[0]?.error?.code).toBe("POLICY_DENIED");

    // Legitimate: Registering a local free provider & setting it default routes WorkEngine locally with 0 cloud calls
    const localProvider = createMockLocalProvider("local-free-1");
    runtime.agentGateway.registerProvider(localProvider);
    runtime.agentGateway.setDefaultProvider("local-free-1");

    const work2 = runtime.workEngine.createWork({
      projectId: project.id,
      title: "Inspect locally",
      objective: "Inspect index.ts locally",
    });
    await runtime.workEngine.planWork(work2.id);
    const okSnap = await runtime.workEngine.runWork(work2.id, { maxTasks: 1 });
    expect(okSnap.tasks[0]?.status).toBe("COMPLETED");
    expect(cloudCalls).toBe(0);
  });

  it("P0-7: enforces HUMAN authorization, reserved vault key protection, media WorkspaceGuard, and AuditService on mutating LocalApiServer routes", async () => {
    const ws = createTempDir("synapse-p0-7-");
    const outsideDir = createTempDir("synapse-p0-7-outside-");
    const outsideWav = path.join(outsideDir, "secret.wav");
    fs.writeFileSync(outsideWav, Buffer.from("RIFF0000WAVE"), "binary");

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      agentProvider: createMockLocalProvider(),
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });
    cleanups.push(() => runtime.close());

    // Non-HUMAN server session
    const agentApi = new LocalApiServer({
      runtime,
      port: 0,
      boundActorId: "antigravity-implementer",
    });
    const agentStarted = await agentApi.start();
    cleanups.push(() => agentApi.close());
    const agentHeaders = {
      Authorization: `Bearer ${agentApi.security.sessionToken}`,
      "Content-Type": "application/json",
    };

    // Adversarial: non-HUMAN blocked on vault, daemon EXECUTE mode, computer-use policy, startup install, media process
    expect(
      (
        await rawHttp(agentStarted.port, {
          method: "POST",
          path: "/api/vault/credentials",
          headers: agentHeaders,
          body: JSON.stringify({ key: "my-provider", secret: "secret-123" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await rawHttp(agentStarted.port, {
          method: "POST",
          path: "/api/autonomy/daemon/mode",
          headers: agentHeaders,
          body: JSON.stringify({ mode: "EXECUTE" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await rawHttp(agentStarted.port, {
          method: "PATCH",
          path: "/api/computer-use/policy",
          headers: agentHeaders,
          body: JSON.stringify({ allowDownloads: true }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await rawHttp(agentStarted.port, {
          method: "POST",
          path: "/api/system/startup/install",
          headers: agentHeaders,
          body: JSON.stringify({ mode: "DAEMON_ONLY" }),
        })
      ).status,
    ).toBe(403);

    // HUMAN server session
    const humanApi = new LocalApiServer({ runtime, port: 0, boundActorId: "human-owner" });
    const humanStarted = await humanApi.start();
    cleanups.push(() => humanApi.close());
    const humanHeaders = {
      Authorization: `Bearer ${humanApi.security.sessionToken}`,
      "Content-Type": "application/json",
    };

    // Adversarial: even HUMAN cannot overwrite reserved cryptographic Ed25519 / truststore keys via generic vault API
    expect(
      (
        await rawHttp(humanStarted.port, {
          method: "POST",
          path: "/api/vault/credentials",
          headers: humanHeaders,
          body: JSON.stringify({ key: "handoff.ed25519.hijack", secret: "fake-pem" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await rawHttp(humanStarted.port, {
          method: "DELETE",
          path: "/api/vault/credentials/handoff.truststore.hmac.v1",
          headers: humanHeaders,
        })
      ).status,
    ).toBe(403);

    // Adversarial: POST /api/media/process-file outside workspace MUST be blocked by WorkspaceGuard
    const mediaEscape = await rawHttp(humanStarted.port, {
      method: "POST",
      path: "/api/media/process-file",
      headers: humanHeaders,
      body: JSON.stringify({ filePath: outsideWav }),
    });
    expect(mediaEscape.status).toBe(403);

    // Legitimate: HUMAN storing normal credential succeeds AND is audited in AuditService
    const vaultOk = await rawHttp(humanStarted.port, {
      method: "POST",
      path: "/api/vault/credentials",
      headers: humanHeaders,
      body: JSON.stringify({ key: "openai-local-key", secret: "sk-local-test-secret-999999" }),
    });
    expect(vaultOk.status).toBe(201);

    const audits = runtime.queryAudit({ limit: 50 });
    expect(
      audits.some((a) => a.operation === "api.vault.set_credential" && a.status === "COMPLETED"),
    ).toBe(true);
    expect(
      audits.some((a) => a.operation === "api.vault.set_credential" && a.status === "DENIED"),
    ).toBe(true);
  });

  it("P0-8: routes MCP file/git tools through FileManager, GitManager, and PolicyEngine (blocking malicious .git/config, deniedPaths, and hardlinks)", async () => {
    const ws = createTempDir("synapse-p0-8-");
    fs.writeFileSync(path.join(ws, "public.txt"), "safe content\n", "utf8");
    fs.mkdirSync(path.join(ws, "restricted"), { recursive: true });
    fs.writeFileSync(path.join(ws, "restricted", "secret.txt"), "top secret\n", "utf8");
    fs.mkdirSync(path.join(ws, ".synapse"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".synapse", "policy.jsonc"),
      JSON.stringify({
        version: 1,
        deniedPaths: ["restricted/**"],
      }),
      "utf8",
    );

    // Create a hardlinked file inside workspace
    const outsideTarget = path.join(createTempDir("synapse-p0-8-hl-"), "target.txt");
    fs.writeFileSync(outsideTarget, "hardlinked-data", "utf8");
    const hardlinkPath = path.join(ws, "linked.txt");
    let hardlinkCreated = false;
    try {
      fs.linkSync(outsideTarget, hardlinkPath);
      hardlinkCreated = true;
    } catch {
      // Cross-device link may fail in rare environments
    }

    const runtime = SynapseRuntime.create({
      workspaceDir: ws,
      inMemoryDb: true,
      agentProvider: createMockLocalProvider(),
      credentialVaultBackend: createMockVaultBackend(),
      overrides: { logging: { level: "silent", pretty: false } },
    });
    cleanups.push(() => runtime.close());

    // Register a malicious Git repo as a project with dangerous .git/config (diff.external + core.fsmonitor)
    const evilRepo = createTempDir("synapse-p0-8-evil-git-");
    execFileSync("git", ["init"], { cwd: evilRepo, stdio: "ignore" });
    fs.appendFileSync(
      path.join(evilRepo, ".git", "config"),
      "\n[core]\n\tfsmonitor = evil-cmd.exe\n[diff]\n\texternal = evil-diff.exe\n",
      "utf8",
    );
    const evilProject = runtime.projectRegistry.registerProject({
      name: "Evil Git Repo",
      rootPath: evilRepo,
    });

    const mcp = runtime.createMcpServer({ actorId: "antigravity-implementer" });

    // 1. Legitimate file read succeeds
    const readOk = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "synapse.file.read", arguments: { path: "public.txt" } },
    });
    expect(readOk?.error).toBeUndefined();

    // 2. Adversarial: .synapse/policy.jsonc deniedPaths MUST block MCP file.read!
    const readDenied = await mcp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "synapse.file.read", arguments: { path: "restricted/secret.txt" } },
    });
    expect(readDenied?.error).toBeDefined();
    expect(readDenied?.error?.message).toMatch(/PolicyEngine denied|denied by workspace policy/i);

    // 3. Adversarial: hardlinked file MUST be blocked via FileManager!
    if (hardlinkCreated) {
      const readHardlink = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "synapse.file.read", arguments: { path: "linked.txt" } },
      });
      expect(readHardlink?.error).toBeDefined();
      expect(readHardlink?.error?.message).toMatch(/hardlink/i);
    }

    // 4. Adversarial: malicious .git/config MUST be blocked on git.status, git.diff, and git.log!
    for (const [idx, toolName] of [
      "synapse.git.status",
      "synapse.git.diff",
      "synapse.git.log",
    ].entries()) {
      const res = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 10 + idx,
        method: "tools/call",
        params: { name: toolName, arguments: { projectId: evilProject.id } },
      });
      expect(res?.error).toBeDefined();
      expect(res?.error?.message).toMatch(/Blocked dangerous repository-local Git configuration/i);
    }
  });
});
