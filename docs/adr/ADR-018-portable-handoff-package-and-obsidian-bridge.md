# ADR-018: Portable ChatGPT Handoff Packages & Isolated Obsidian Bridge

- **Status:** Accepted
- **Date:** 2026-12-04
- **Stage:** Stage 6 — Ecosystem Integration, Agent Continuity & Development Handoff

## Context

ChatGPT operates outside the local STDIO boundary, and no personal Obsidian vault path has been provided by the user. Rather than inventing fake live integrations or exposing `LocalApiServer` over public tunnels, SYNAPSE needed safe, verifiable, offline-first bridges for both systems.

## Decision

1. **Portable Handoff Package (`src/modules/handoff-package/`):** Export/verify/import structured directory packages (`manifest.json`, `workorder.json`, `project-state.json`, `architecture-context.md`, `session-handoff.md`, `evidence.json`, `attachments/`) protected by per-file SHA-256 hashes, canonical `manifestContentSha256`, unexpected-file/symlink rejection, `Redactor` scrubbing, `PromptInjectionGuard` scanning, and `untrusted: true` tagging.
2. **Configurable Obsidian Bridge (`src/modules/obsidian-bridge/`):** Export redacted YAML-frontmatter Markdown (`managed_by: synapse`, `synapse_id`, `content_sha256`, `source_commit`) into `<Vault>/SYNAPSE/` using atomic temp-file renames, idempotent re-exports, and strict conflict detection that never overwrites unmanaged or user-edited notes. Restrict reverse import to explicit opt-in (`allowReverseImport: true`) for `#synapse-input` notes only, validated through `Redactor` and `PromptInjectionGuard`.

## Consequences

- Eliminates error-prone manual copy-paste between ChatGPT and SYNAPSE while treating every imported artifact as untrusted data.
- Obsidian integration is thoroughly verified in isolated temporary vaults without assuming or touching any personal vault path.
