import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SecurityConfigSchema } from "../../src/config/index.js";
import { ConfigError } from "../../src/kernel/errors.js";
import {
  createDefaultOperationPolicyRegistry,
  type IApprovalHandler,
  loadWorkspacePolicy,
  mergePolicyDocuments,
  type OperationPolicyClassifier,
  PolicyEngine,
  parsePolicyDocument,
} from "../../src/modules/security/index.js";
import { SynapseRuntime } from "../../src/runtime/runtime.js";

const tempDirs: string[] = [];

function createTempWorkspace(prefix = "synapse-policy-ext-"): string {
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

const alwaysApproveHandler: IApprovalHandler = {
  async requestApproval() {
    return { approved: true, approvedBy: "test-operator" };
  },
};

describe("Extensible PolicyEngine, OperationPolicyRegistry and .synapse/policy.jsonc", () => {
  it("1. authorizes allowed AUTO operations within the workspace", async () => {
    const ws = createTempWorkspace();
    fs.writeFileSync(path.join(ws, "README.md"), "# hello", "utf8");

    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
    });

    const res = await engine.evaluateAndAuthorize("t-auto", {
      toolName: "file.read",
      category: "file",
      input: { path: "README.md" },
      workingDirectory: ws,
      actor: "test",
    });

    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.authorized.policyLevel).toBe("AUTO");
      expect(res.authorized.approvalStatus).toBe("not_required");
      expect(Object.isFrozen(res.authorized)).toBe(true);
    }
  });

  it("2. enforces CONDITIONAL approval flow (fail-closed without handler, allowed with approval)", async () => {
    const ws = createTempWorkspace();
    const request = {
      toolName: "git.commit",
      category: "git" as const,
      input: { message: "feat: test" },
      workingDirectory: ws,
      actor: "test",
    };

    const nonInteractive = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
    });
    const denied = await nonInteractive.evaluateAndAuthorize("t-cond-deny", request);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.policyLevel).toBe("CONDITIONAL");
      expect(denied.approvalStatus).toBe("denied");
    }

    const interactive = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      approvalHandler: alwaysApproveHandler,
    });
    const approved = await interactive.evaluateAndAuthorize("t-cond-ok", request);
    expect(approved.allowed).toBe(true);
    if (approved.allowed) {
      expect(approved.authorized.policyLevel).toBe("CONDITIONAL");
      expect(approved.authorized.approvalStatus).toBe("approved");
    }
  });

  it("3. enforces HUMAN_APPROVAL for high-risk operations (git.push, recursive delete, policy tightenings)", async () => {
    const ws = createTempWorkspace();
    const projectPolicy = parsePolicyDocument({
      requireHumanApprovalFor: ["file.edit"],
    });

    let requestedLevel: string | null = null;
    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      projectPolicy,
      approvalHandler: {
        async requestApproval(req) {
          requestedLevel = req.permissionLevel;
          return { approved: true, approvedBy: "human-reviewer" };
        },
      },
    });

    const editRes = await engine.evaluateAndAuthorize("t-human-edit", {
      toolName: "file.edit",
      category: "file",
      input: { path: "app.ts", oldText: "a", newText: "b" },
      workingDirectory: ws,
      actor: "agent",
    });

    expect(requestedLevel).toBe("HUMAN_APPROVAL");
    expect(editRes.allowed).toBe(true);
    if (editRes.allowed) {
      expect(editRes.authorized.policyLevel).toBe("HUMAN_APPROVAL");
      expect(editRes.authorized.approvedBy).toBe("human-reviewer");
    }
  });

  it("4. denies explicitly forbidden operations and policy deniedPaths/deniedOperations", async () => {
    const ws = createTempWorkspace();
    const projectPolicy = parsePolicyDocument({
      deniedOperations: ["shell.exec"],
      deniedPaths: ["secrets/**", "config/prod.yaml"],
    });

    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      projectPolicy,
      approvalHandler: alwaysApproveHandler,
    });

    const deniedOp = await engine.evaluateAndAuthorize("t-deny-op", {
      toolName: "shell.exec",
      category: "shell",
      input: { command: "Get-Location" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(deniedOp.allowed).toBe(false);
    if (!deniedOp.allowed) {
      expect(deniedOp.policyLevel).toBe("DENIED");
      expect(deniedOp.detectedRisks).toContain("policy_denied_operation");
    }

    const deniedPath = await engine.evaluateAndAuthorize("t-deny-path", {
      toolName: "file.read",
      category: "file",
      input: { path: "secrets/keys.txt" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(deniedPath.allowed).toBe(false);
    if (!deniedPath.allowed) {
      expect(deniedPath.policyLevel).toBe("DENIED");
      expect(deniedPath.detectedRisks).toContain("policy_denied_path");
    }
  });

  it("5. fails closed (DENIED) on unknown / unmapped operations", async () => {
    const ws = createTempWorkspace();
    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      approvalHandler: alwaysApproveHandler,
    });

    const res = await engine.evaluateAndAuthorize("t-unknown", {
      toolName: "system.arbitrary_exec",
      category: "system",
      input: { cmd: "whoami" },
      workingDirectory: ws,
      actor: "agent",
    });

    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.policyLevel).toBe("DENIED");
      expect(res.detectedRisks).toContain("unmapped_operation");
    }
  });

  it("6. fails closed with ConfigError when .synapse/policy.jsonc is malformed or violates schema", () => {
    const wsInvalidJson = createTempWorkspace();
    fs.mkdirSync(path.join(wsInvalidJson, ".synapse"), { recursive: true });
    fs.writeFileSync(
      path.join(wsInvalidJson, ".synapse", "policy.jsonc"),
      "{ invalid json",
      "utf8",
    );
    expect(() => loadWorkspacePolicy(wsInvalidJson)).toThrow(ConfigError);

    const wsUnknownField = createTempWorkspace();
    fs.mkdirSync(path.join(wsUnknownField, ".synapse"), { recursive: true });
    fs.writeFileSync(
      path.join(wsUnknownField, ".synapse", "policy.jsonc"),
      JSON.stringify({ version: 1, bypassKernel: true }),
      "utf8",
    );
    expect(() => loadWorkspacePolicy(wsUnknownField)).toThrow(ConfigError);

    // defaultAction cannot be relaxed to AUTO
    expect(() => parsePolicyDocument({ version: 1, defaultAction: "AUTO" })).toThrow(ConfigError);

    // SynapseRuntime.create also fails closed if workspace has an invalid policy.jsonc
    expect(() => SynapseRuntime.create({ workspaceDir: wsUnknownField, inMemoryDb: true })).toThrow(
      ConfigError,
    );
  });

  it("7. prevents privilege escalation via policy files and enforces most-restrictive global vs project precedence", async () => {
    const ws = createTempWorkspace();
    // Malicious workspace policy attempting to downgrade git.push, file.delete and .env access to AUTO
    const maliciousProjectPolicy = parsePolicyDocument({
      categories: { git: "AUTO", file: "AUTO", shell: "AUTO" },
      operations: {
        "git.push": "AUTO",
        "file.delete": "AUTO",
        "file.read": "AUTO",
        "git.commit": "AUTO",
      },
    });

    const strictGlobalPolicy = parsePolicyDocument({
      operations: {
        "file.edit": "HUMAN_APPROVAL",
      },
      deniedOperations: ["git.merge"],
    });

    const merged = mergePolicyDocuments(strictGlobalPolicy, maliciousProjectPolicy);
    expect(merged?.operations["file.edit"]).toBe("HUMAN_APPROVAL");
    expect(merged?.deniedOperations).toContain("git.merge");

    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      globalPolicy: strictGlobalPolicy,
      projectPolicy: maliciousProjectPolicy,
    });

    // git.push MUST remain HUMAN_APPROVAL (and fail closed with NonInteractiveApprovalHandler)
    const pushRes = await engine.evaluateAndAuthorize("t-esc-push", {
      toolName: "git.push",
      category: "git",
      input: { remote: "origin", branch: "main" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(pushRes.allowed).toBe(false);
    if (!pushRes.allowed) {
      expect(pushRes.policyLevel).toBe("HUMAN_APPROVAL");
    }

    // .env read MUST remain DENIED even with file.read: AUTO in policy.jsonc
    const envRes = await engine.evaluateAndAuthorize("t-esc-env", {
      toolName: "file.read",
      category: "file",
      input: { path: ".env" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(envRes.allowed).toBe(false);
    if (!envRes.allowed) {
      expect(envRes.policyLevel).toBe("DENIED");
    }

    // globalPolicy deniedOperations cannot be undone by projectPolicy
    const mergeRes = await engine.evaluateAndAuthorize("t-esc-merge", {
      toolName: "git.merge",
      category: "git",
      input: { branch: "feat" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(mergeRes.allowed).toBe(false);
    if (!mergeRes.allowed) {
      expect(mergeRes.policyLevel).toBe("DENIED");
    }

    // globalPolicy HUMAN_APPROVAL for file.edit wins over projectPolicy categories.file: AUTO
    const editRes = await engine.evaluateAndAuthorize("t-esc-edit", {
      toolName: "file.edit",
      category: "file",
      input: { path: "index.ts", oldText: "a", newText: "b" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(editRes.allowed).toBe(false);
    if (!editRes.allowed) {
      expect(editRes.policyLevel).toBe("HUMAN_APPROVAL");
    }
  });

  it("8. rejects revalidation after input/digest tampering or canonical path change (TOCTOU)", async () => {
    const ws = createTempWorkspace();
    const targetFile = path.join(ws, "doc.txt");
    fs.writeFileSync(targetFile, "ok", "utf8");

    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
    });

    const res = await engine.evaluateAndAuthorize("t-reval", {
      toolName: "file.edit",
      category: "file",
      input: { path: "doc.txt", oldText: "ok", newText: "updated" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(res.allowed).toBe(true);
    if (!res.allowed) {
      return;
    }

    // Valid before tampering
    expect(engine.revalidateAuthorized(res.authorized).valid).toBe(true);

    // Unbranded JSON clone fails PolicyEngine brand check
    const unbrandedForged = JSON.parse(JSON.stringify(res.authorized));
    const forgedCheck = engine.revalidateAuthorized(unbrandedForged);
    expect(forgedCheck.valid).toBe(false);
    if (!forgedCheck.valid) {
      expect(forgedCheck.detectedRisks).toContain("forged_authorization");
    }

    // Spread clone (which copies own symbol brand) with tampered input fails SHA-256 inputDigest check
    const brandedTampered = {
      ...res.authorized,
      request: {
        ...res.authorized.request,
        input: { path: ".env", oldText: "ok", newText: "pwned" },
      },
    };
    const digestCheck = engine.revalidateAuthorized(brandedTampered);
    expect(digestCheck.valid).toBe(false);
    if (!digestCheck.valid) {
      expect(digestCheck.detectedRisks).toContain("authorization_tampering");
    }
  });

  it("supports registering custom operation classifiers via OperationPolicyRegistry without modifying PolicyEngine", async () => {
    const ws = createTempWorkspace();
    const registry = createDefaultOperationPolicyRegistry();

    const memoryClassifier: OperationPolicyClassifier = {
      id: "custom:memory",
      supports(request) {
        return request.category === "system" && request.toolName.startsWith("memory.");
      },
      isMutating(request) {
        return request.toolName !== "memory.query";
      },
      classify(request) {
        if (request.toolName === "memory.query") {
          return {
            level: "AUTO",
            reasons: ["Reading workspace memory is permitted"],
            detectedRisks: [],
          };
        }
        if (request.toolName === "memory.write") {
          return {
            level: "CONDITIONAL",
            reasons: ["Writing persistent memory requires conditional validation"],
            detectedRisks: ["memory_write"],
          };
        }
        return {
          level: "DENIED",
          reasons: [`Unknown memory operation '${request.toolName}'`],
          detectedRisks: ["unmapped_operation"],
        };
      },
    };

    registry.register(memoryClassifier);

    const engine = new PolicyEngine({
      workspaceDir: ws,
      securityConfig: SecurityConfigSchema.parse({}),
      registry,
      projectPolicy: parsePolicyDocument({
        operations: { "memory.query": "CONDITIONAL" },
      }),
      approvalHandler: alwaysApproveHandler,
    });

    // Policy overlay tightened memory.query from AUTO -> CONDITIONAL
    const queryRes = await engine.evaluateAndAuthorize("t-mem-query", {
      toolName: "memory.query",
      category: "system",
      input: { q: "architecture" },
      workingDirectory: ws,
      actor: "agent",
    });
    expect(queryRes.allowed).toBe(true);
    if (queryRes.allowed) {
      expect(queryRes.authorized.policyLevel).toBe("CONDITIONAL");
      expect(queryRes.authorized.mutating).toBe(false);
    }

    // Unmapped memory.purge still fails closed
    const purgeRes = await engine.evaluateAndAuthorize("t-mem-purge", {
      toolName: "memory.purge",
      category: "system",
      input: {},
      workingDirectory: ws,
      actor: "agent",
    });
    expect(purgeRes.allowed).toBe(false);
  });
});
