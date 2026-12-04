# SYNAPSE — Testing & Verification Guide

## 1. Standard Validation Commands

```powershell
npm run typecheck
npm run lint
npm test
npm run build
node scripts/audit-deps.mjs
```

> **Timeout Guidance:** The full `vitest run` suite runs 46+ test files (including SQLite migrations, HTTP/SSE server, MCP STDIO child processes, and E2E flows) and takes ~110–150 seconds on Windows. Always configure timeouts `>= 180s` locally and `>= 15 minutes` in GitHub Actions CI.

## 2. Test Layers

| Directory | Purpose |
| --- | --- |
| `tests/unit/` | Fast isolated tests for kernel, storage migrations, repositories, planner, handoff ledger, handoff packages, and parsers |
| `tests/integration/` | Multi-module tests: SQLite persistence, LocalApiServer, MCP STDIO real child-process client, Obsidian Bridge temp vault |
| `tests/security/` | Adversarial security suites: redactor, workspace guard, prompt injection, self-approval, agent-to-agent approval, identity spoofing, replay, tampering, scope elevation |
| `tests/e2e/` | End-to-end multi-stage lifecycle and Stage 6 Ecosystem Scenarios A–F |

## 3. Running Targeted Suites

```powershell
npx vitest run tests/security/
npx vitest run tests/integration/mcp-stdio.test.ts
npx vitest run tests/e2e/stage6-ecosystem-handoff.test.ts
```

## 4. Architecture & Hygiene Audits

- **Dependency & Cycle Audit:** `node scripts/audit-deps.mjs` — exits non-zero if any file cycle, module cycle, or `src/kernel/` outgoing import is detected.
- **Secret Scan:** Never commit real keys, `.env`, `.db`, `.pem`, or private tokens. Synthetic fixtures in `tests/security/` must use clearly fake values.
- **Skipped Tests Policy:** Only opt-in external/paid tests (e.g., live Gemini API calls) may be skipped by default; every skipped test must have an explicit reason recorded in verification reports.
