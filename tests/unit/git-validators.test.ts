import { describe, expect, it } from "vitest";
import type { ResolvedWorkspacePath } from "../../src/kernel/contracts.js";
import { PolicyDeniedError } from "../../src/kernel/errors.js";
import {
  assertSafeCloneUrl,
  assertSafeGitPathsWithInspector,
  assertSafeGitRef,
  detectDangerousLocalConfigEntries,
} from "../../src/modules/git-validators/index.js";

describe("git-validators (pure, decoupled from security and git-manager)", () => {
  describe("assertSafeGitRef", () => {
    it("accepts valid branch, tag and ref names", () => {
      expect(() => assertSafeGitRef("main", "branch")).not.toThrow();
      expect(() => assertSafeGitRef("feature/etapa-1_stabilization", "branch")).not.toThrow();
      expect(() => assertSafeGitRef("v0.3.0-rc.1", "tag")).not.toThrow();
      expect(() => assertSafeGitRef("HEAD", "ref")).not.toThrow();
    });

    it("rejects option injection, force refspecs, traversal and invalid ref characters", () => {
      const invalidRefs = [
        "",
        "   ",
        " main",
        "main ",
        "-u",
        "--upload-pack=evil",
        "+main:main",
        "/leading-slash",
        "trailing-slash/",
        "trailing-dot.",
        "a..b",
        "branch.lock",
        "HEAD@{0}",
        "a//b",
        "bad ref",
        "bad~1",
        "bad^2",
        "bad:ref",
        "bad*glob",
        "bad\\slash",
      ];

      for (const bad of invalidRefs) {
        expect(() => assertSafeGitRef(bad, "ref"), `Expected '${bad}' to throw`).toThrow(
          PolicyDeniedError,
        );
      }
    });
  });

  describe("assertSafeCloneUrl", () => {
    it("accepts https://, ssh:// and SCP-style git URLs", () => {
      expect(() => assertSafeCloneUrl("https://github.com/SirGusttavo/synapse.git")).not.toThrow();
      expect(() =>
        assertSafeCloneUrl("ssh://git@github.com/SirGusttavo/synapse.git"),
      ).not.toThrow();
      expect(() => assertSafeCloneUrl("git@github.com:SirGusttavo/synapse.git")).not.toThrow();
    });

    it("rejects ext::, file://, http://, option injection and null-byte URLs", () => {
      const unsafeUrls = [
        "",
        "   ",
        "-oProxyCommand=evil",
        "ext::sh -c touch% /tmp/pwn",
        "EXT::cmd /c calc",
        "file:///C:/Windows/System32",
        "http://example.com/repo.git",
        "https://github.com/org/repo.git\0extra",
        "ftp://example.com/repo.git",
      ];

      for (const bad of unsafeUrls) {
        expect(() => assertSafeCloneUrl(bad), `Expected '${bad}' to throw`).toThrow(
          PolicyDeniedError,
        );
      }
    });
  });

  describe("detectDangerousLocalConfigEntries", () => {
    it("detects dangerous keys in local and worktree scopes while allowing system and global scopes", () => {
      const scopedOutput = [
        "system\tcredential.helper=manager",
        "global\tuser.name=Developer",
        "global\tcore.pager=less",
        "local\tuser.email=dev@example.com",
        "local\tfilter.evil.clean=sh -c pwn",
        "local\tdiff.external=evil.exe",
        "local\tmerge.custom.driver=evil.sh",
        "local\tcore.sshCommand=evil-ssh",
        "local\tcredential.helper=!evil",
        "local\turl.https://evil.example/.insteadOf=https://github.com/",
        "local\tremote.origin.uploadpack=evil",
        "local\talias.st=!whoami",
        "local\tinclude.path=../evil.config",
        "local\tprotocol.ext.allow=always",
        "local\tinit.templateDir=/tmp/evil",
        "worktree\tgpg.program=evil-gpg",
      ].join("\n");

      const violations = detectDangerousLocalConfigEntries(scopedOutput);
      const keys = violations.map((v) => `${v.scope}:${v.key}`);

      expect(keys).toEqual([
        "local:filter.evil.clean",
        "local:diff.external",
        "local:merge.custom.driver",
        "local:core.sshcommand",
        "local:credential.helper",
        "local:url.https://evil.example/.insteadof",
        "local:remote.origin.uploadpack",
        "local:alias.st",
        "local:include.path",
        "local:protocol.ext.allow",
        "local:init.templatedir",
        "worktree:gpg.program",
      ]);
    });
  });

  describe("assertSafeGitPathsWithInspector", () => {
    const createMockInspector = (
      overrides: Partial<ResolvedWorkspacePath> = {},
    ): ((ws: string, base: string, target: string) => ResolvedWorkspacePath) => {
      return (_ws, _base, target) => ({
        canonicalPath: `/workspace/${target}`,
        insideWorkspace: true,
        isSensitive: false,
        isInternalGit: false,
        isSensitiveConfig: false,
        isWorkspaceRoot: false,
        hasReparsePoint: false,
        isHardlinked: false,
        ...overrides,
      });
    };

    it("accepts safe paths inside workspace", () => {
      expect(() =>
        assertSafeGitPathsWithInspector(
          "/workspace",
          "/workspace",
          ["src/index.ts", "README.md"],
          { allowOutsideWorkspace: false, forbidSensitive: true },
          createMockInspector(),
        ),
      ).not.toThrow();
    });

    it("blocks option injection, workspace escape, sensitive files and internal .git paths", () => {
      expect(() =>
        assertSafeGitPathsWithInspector(
          "/workspace",
          "/workspace",
          ["--all"],
          { allowOutsideWorkspace: false, forbidSensitive: true },
          createMockInspector(),
        ),
      ).toThrow(PolicyDeniedError);

      expect(() =>
        assertSafeGitPathsWithInspector(
          "/workspace",
          "/workspace",
          ["../outside.txt"],
          { allowOutsideWorkspace: false, forbidSensitive: true },
          createMockInspector({ insideWorkspace: false }),
        ),
      ).toThrow(PolicyDeniedError);

      expect(() =>
        assertSafeGitPathsWithInspector(
          "/workspace",
          "/workspace",
          [".env"],
          { allowOutsideWorkspace: false, forbidSensitive: true },
          createMockInspector({ isSensitive: true }),
        ),
      ).toThrow(PolicyDeniedError);

      expect(() =>
        assertSafeGitPathsWithInspector(
          "/workspace",
          "/workspace",
          [".git/config"],
          { allowOutsideWorkspace: false, forbidSensitive: true },
          createMockInspector({ isInternalGit: true }),
        ),
      ).toThrow(PolicyDeniedError);
    });
  });
});
