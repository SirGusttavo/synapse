# SYNAPSE — Architecture Map

> **Authority Level 3:** Grounded in `src/` layout and verified by `scripts/audit-deps.mjs`.

## 1. Layered Dependency Rules

```text
CLI / MCP STDIO / LocalApiServer / Workspace UI
                    │
                    ▼
          src/runtime/ (SynapseRuntime)
                    │
                    ▼
        src/modules/* (acyclic feature modules)
               │          │
               ▼          ▼
      src/storage/     src/config/
               │          │
               └────┬─────┘
                    ▼
              src/kernel/ (ZERO outgoing imports)
```

**Enforced Invariants:**
- `src/kernel/` has **zero** imports to `config`, `storage`, `modules`, `runtime`, or `cli`.
- `src/modules/*` forms a strict **DAG** (no file cycles, no cross-module cycles).
- `src/storage/` owns `node:sqlite` (`DatabaseSync`, WAL mode, foreign keys ON, FTS5) and append-only migrations (`001`–`016`).

## 2. Module Inventory

### Foundation & Governance (Stages 1–3)
- `security/` — `PolicyEngine`, `WorkspaceGuard`, `Redactor`, `PromptInjectionGuard`, `CredentialVault` (Windows Credential Manager)
- `audit/` — Append-only `AuditService` with automatic secret redaction
- `file-manager/` — Workspace-bounded file read/write/list/search
- `git-manager/` & `git-validators/` — Safe `git` status/diff/log/commit/branch inspection without shell interpolation
- `shell-manager/` — `ShellManager` + `PowerShellAdapter` built over kernel `NodeProcessRunner` (`shell: false`)
- `command-analyzer/` — Risk classification (`LOW` / `MEDIUM` / `HIGH` / `CRITICAL`) for commands
- `task-manager/` & `execution-engine/` — `ToolRegistry` (21+ typed tools) and governed execution pipeline
- `agent-gateway/` — Provider-agnostic LLM gateway (`ProviderRouter`, Ollama, OpenAI-compatible, Gemini opt-in)
- `project-registry/`, `memory-store/`, `context-bridge/`, `planner/`, `work-engine/` — Project isolation, persistent memory, context assembly, deterministic DAG planning, `WorkEngine`, `WorkRecoveryService`, `ApprovalCenter`
- `local-api/` & `workspace-ui/` — Loopback-only HTTP/SSE server (`127.0.0.1:4789`) and zero-bloat web workspace UI

### Autonomous Operations & Intelligence (Stages 4–5)
- `autonomy/` — `SynapseDaemon`, `PersistentScheduler`, `ProcessLeaseManager`, `AutonomyPolicyEngine`, `ResourceManager`, `GoalManager`
- `research-engine/`, `knowledge-pipeline/`, `knowledge-radar/`, `learning-intelligence/`, `briefing/` — Respectful web/YouTube discovery, FTS5 knowledge base, learning tracks, daily briefings, notifications
- `audiovisual/` — Media ingestion, FFmpeg/Whisper adapters with graceful degradation
- `semantic-knowledge/` — SQLite vector embeddings & hybrid semantic+FTS5 search
- `computer-use/` — Governed browser/desktop automation with policy/approval gates
- `windows-integration/` — `WindowsStartupManager` (`HKCU\Run` fallback on non-admin Windows 11)
- `system-diagnostics/` — Host binary, database, provider, and workspace health checks

### Ecosystem Integration & Handoff (Stage 6)
- `handoff-ledger/` — Server-verified `ActorRegistry` (`ActorPrincipal`), `HandoffLedgerService` (`WorkOrder`, `RunReceipt`, `ReviewVerdict`, immutable transitions, 3-cycle review circuit breaker → `ESCALATED_TO_HUMAN`)
- `mcp-server/` — Local JSON-RPC 2.0 MCP Server over STDIO exposing governed read/proposal/verification tools, resources, and prompts with Zod validation, scope/capability checks, rate limiting, and cancellation
- `handoff-package/` — Portable ChatGPT Context Bridge exporting/importing SHA-256-verified, redacted, prompt-injection-scanned Handoff Packages (`manifest.json`, `workorder.json`, `project-state.json`, `architecture-context.md`, `session-handoff.md`, `evidence.json`, `attachments/`)
- `obsidian-bridge/` — Configurable Obsidian Markdown adapter exporting managed YAML-frontmatter notes to `<Vault>/SYNAPSE/`, detecting conflicts/unmanaged files, and supporting opt-in `#synapse-input` reverse ingestion

## 3. Storage & Migrations

SQLite database (default `.synapse/synapse.db`, WAL mode, `PRAGMA foreign_keys = ON`):
- `001`–`003`: Tasks, audit logs, agent sessions
- `004`–`006`: Projects, works/tasks/events, memory store
- `007`: Providers, work approvals (`work_approvals`)
- `008`–`011`: Daemon leases, schedules, research/knowledge/FTS5, learning, briefings/notifications
- `012`–`015`: Long-term goals, audiovisual media assets, semantic embeddings, computer-use & startup state
- `016`: Stage 6 `agent_principals`, `approval_governance` (expiry, content digest, actor kind, single-use nonce/consumed), `agent_work_orders`, `agent_run_receipts`, `agent_review_verdicts`, `agent_handoff_transitions`
