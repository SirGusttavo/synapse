# SYNAPSE Continuity Documentation

This directory provides self-contained operational continuity so any agent or engineer can resume work on SYNAPSE without relying on previous chat transcripts.

## Source-of-Truth Order

1. **Code & Tests** (`src/`, `tests/`)
2. **Approved ADRs** (`docs/adr/ADR-*.md`)
3. **Technical Documentation** (`docs/*.md`, `ARCHITECTURE_MAP.md`, `SECURITY_INVARIANTS.md`)
4. **`PROJECT_STATE.md`** (current verified snapshot)
5. **`SESSION_HANDOFF.md`** (latest session transition notes)

## Document Index

| Document | Purpose |
| --- | --- |
| [PROJECT_STATE.md](PROJECT_STATE.md) | Verified snapshot of modules, migrations, tools, routes, tests, and environment |
| [ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md) | Layering, module dependency graph, storage topology, and runtime wiring |
| [DEVELOPMENT_PROTOCOL.md](DEVELOPMENT_PROTOCOL.md) | Session start/end routines, coding standards, PR/commit workflow, and WorkOrder lifecycle |
| [INTEGRATION_ROADMAP.md](INTEGRATION_ROADMAP.md) | Ecosystem integration status (ChatGPT, Antigravity, MCP, GitHub, Obsidian, PowerShell) |
| [SECURITY_INVARIANTS.md](SECURITY_INVARIANTS.md) | Non-negotiable security controls, threat model, and human-only approval rules |
| [SESSION_HANDOFF.md](SESSION_HANDOFF.md) | Latest session outcomes, commits, pending items, and next recommended action |
| [DECISION_LOG.md](DECISION_LOG.md) | Index of ADRs (`ADR-001` through latest) and key technical decisions |
| [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) | Real environment limitations, missing host binaries, and non-live integrations |
| [TESTING_GUIDE.md](TESTING_GUIDE.md) | How to run unit, integration, security, E2E, and architecture checks |
| [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) | Pre-push, PR, and release verification checklist |
| [MCP_TOOLS_AUDIT.md](MCP_TOOLS_AUDIT.md) | Complete security and capability audit of all 17 governed MCP tools |
| [MCP_ANTIGRAVITY_CONFIG.md](MCP_ANTIGRAVITY_CONFIG.md) | Safe Antigravity local MCP STDIO client configuration template |
| [CHATGPT_HANDOFF_GUIDE.md](CHATGPT_HANDOFF_GUIDE.md) | Portable Handoff Package format (v2.0.0 Ed25519 signed & v1.0.0 legacy) |
| [Validation Reports (`docs/validation/`)](../validation/CONTINUOUS_VALIDATION_ARCHITECTURE.md) | Stage 7.2 & 7.3 validation reports including [STAGE_7_3_INITIAL_AUDIT.md](../validation/STAGE_7_3_INITIAL_AUDIT.md), Provider Compatibility Matrix, Benchmarks, Stress, Memory, Autonomy, and Security |
| [Stage 8 Architecture Foundation](../STAGE_8_ARCHITECTURE.md) | [STAGE_8_ARCHITECTURE.md](../STAGE_8_ARCHITECTURE.md), [STAGE_8_ROADMAP.md](../STAGE_8_ROADMAP.md), and [STAGE_8_ACCEPTANCE_CRITERIA.md](../STAGE_8_ACCEPTANCE_CRITERIA.md) |

## Quick Start for Incoming Agents

1. Read root [AGENTS.md](../../AGENTS.md).
2. Read [PROJECT_STATE.md](PROJECT_STATE.md) and [SESSION_HANDOFF.md](SESSION_HANDOFF.md).
3. Verify `git status --short --branch` and `git log -n 5 --oneline`.
4. Consult [SECURITY_INVARIANTS.md](SECURITY_INVARIANTS.md) before changing governance, API, MCP, or execution code.
