# SYNAPSE — Antigravity Local MCP STDIO Configuration Guide

> **Integration Status:**
> - **SYNAPSE Local MCP STDIO Server + Child-Process Client Verification:** `IMPLEMENTED AND VERIFIED` (`tests/integration/mcp-stdio.test.ts`).
> - **Live Antigravity Host Registration:** `PREPARED` (global IDE MCP config is intentionally NOT modified automatically; follow the safe backup steps below).

## 1. Prerequisites

1. Build SYNAPSE cleanly:
   ```powershell
   npm run build
   ```
2. Back up any existing global Antigravity MCP config file BEFORE editing it:
   ```powershell
   Copy-Item "$env:USERPROFILE\.gemini\antigravity\mcp_config.json" "$env:USERPROFILE\.gemini\antigravity\mcp_config.backup.$(Get-Date -Format 'yyyyMMdd-HHmmss').json"
   ```

## 2. MCP Server Entry Template (No Embedded Secrets)

Add the following entry under `"mcpServers"` in your local MCP client configuration:

```json
{
  "mcpServers": {
    "synapse-local": {
      "command": "node",
      "args": [
        "C:/Users/user/Downloads/synapse/dist/cli/main.js",
        "mcp",
        "serve",
        "--workspace",
        "C:/Users/user/Downloads/synapse",
        "--actor",
        "antigravity-implementer"
      ],
      "env": {}
    }
  }
}
```

## 3. Exposed vs. Prohibited Tools

- **Exposed (17 governed tools):** `synapse.status`, `synapse.project.list`, `synapse.project.inspect`, `synapse.file.list`, `synapse.file.read`, `synapse.file.search`, `synapse.git.status`, `synapse.git.diff`, `synapse.git.log`, `synapse.work.list`, `synapse.work.inspect`, `synapse.audit.query`, `synapse.diagnostics.run`, `synapse.workorder.create`, `synapse.workorder.update`, `synapse.workorder.review`, `synapse.verify.run`.
- **Intentionally Prohibited:** arbitrary shell execution, unrestricted file write/delete, `git push`, `git merge`, policy mutations, and credential vault access.
- **Note on ChatGPT:** ChatGPT cannot connect directly to this local STDIO process. Use the portable **Handoff Package** (`synapse handoff export|import|verify`) for ChatGPT continuity.
