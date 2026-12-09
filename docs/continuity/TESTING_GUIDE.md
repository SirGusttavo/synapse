# SYNAPSE — Testing & Verification Guide

## 1. Standard Validation Commands

```powershell
npm run typecheck
npm run lint
npm test
npm run build
node scripts/audit-deps.mjs
```

> **Timeout & Multi-OS CI Guidance:** The full `vitest run` suite runs **58 test files (192 passing + 1 opt-in skipped)** — including SQLite migrations (`001`–`017`), HTTP/SSE server, MCP STDIO child processes, Ed25519 crypto & HMAC trust store, Ledger CAS concurrency, Stage 6.3 P0/P1 regressions, Stage 6.4 20-scenario WorkOrder ↔ WorkItem operational E2E integration, and UI E2E flows — and completes in ~95–135 seconds locally on Windows (0 timeouts). GitHub Actions CI (`.github/workflows/ci.yml`) runs a `static-quality` job followed by a cross-platform `verify-matrix` across `ubuntu-latest` and `windows-latest` (`fail-fast: false`, `timeout-minutes: 20`) so Windows PowerShell/NTFS/Credential Manager behavior and Linux POSIX behavior are both validated continuously.

## 2. Test Layers

| Directory | Purpose |
| --- | --- |
| `tests/unit/` | Fast isolated tests for kernel, storage migrations, repositories, planner, handoff ledger, handoff packages, and parsers |
| `tests/integration/` | Multi-module tests: SQLite persistence, LocalApiServer, MCP STDIO real child-process client, Obsidian Bridge temp vault, and Stage 6.3 P1 architectural remediation (`stage6-3-p1-remediation.test.ts`) |
| `tests/security/` | Adversarial security suites: redactor, workspace guard, prompt injection, self-approval, agent-to-agent approval, identity spoofing, replay, tampering, scope elevation, and Stage 6.3 P0 blocker regressions (`stage6-3-p0-remediation.test.ts`) |
| `tests/e2e/` | End-to-end multi-stage lifecycle and Stage 6 Ecosystem Scenarios A–F |

## 3. Running Targeted Suites

```powershell
npx vitest run tests/security/
npx vitest run tests/security/stage6-3-p0-remediation.test.ts
npx vitest run tests/integration/stage6-3-p1-remediation.test.ts
npx vitest run tests/e2e/stage6-4-operational-integration.test.ts
npx vitest run tests/integration/mcp-stdio.test.ts
npx vitest run tests/e2e/stage6-ecosystem-handoff.test.ts
```

## 4. Architecture & Hygiene Audits

- **Dependency & Cycle Audit:** `node scripts/audit-deps.mjs` — exits non-zero if any file cycle, module cycle, or `src/kernel/` outgoing import is detected.
- **Secret Scan:** Never commit real keys, `.env`, `.db`, `.pem`, or private tokens. Synthetic fixtures in `tests/security/` must use clearly fake values.
- **Skipped Tests Policy:** Only opt-in external/paid tests (e.g., live Gemini API calls) may be skipped by default; every skipped test must have an explicit reason recorded in verification reports.
