# SYNAPSE PowerShell Operational Scripts

Compatible with Windows PowerShell 5.1 (`powershell.exe`) and PowerShell 7 (`pwsh.exe`).
All scripts operate without Administrator elevation, never modify global Windows configuration, never auto-register startup tasks or firewall rules, and support `-WhatIf` / `-Confirm` where mutating actions occur.

| Script | Purpose | Mutating / Supports `-WhatIf` |
| --- | --- | --- |
| `diagnose-env.ps1` | Inspect Node, npm, Git, PowerShell, and optional tools (Ollama, FFmpeg, Whisper) | Read-only |
| `check-deps.ps1` | Inspect `package.json` deps & run `scripts/audit-deps.mjs` | Read-only |
| `check-git.ps1` | Inspect branch, HEAD, working tree, ahead/behind `origin/main` | Read-only (`-FetchRemote` optional) |
| `verify-integrity.ps1` | Run `typecheck`, `lint`, `audit-deps`, and `build` | Builds `dist/` |
| `run-tests.ps1` | Execute Vitest full suite or filtered tests with duration report | Read-only test run |
| `collect-diagnostics.ps1` | Export redacted diagnostics JSON (excludes `.env` & DB) | Writes output file (`-WhatIf`) |
| `start-local.ps1` | Start loopback-only (`127.0.0.1`) LocalApiServer / UI | Starts local process (`-WhatIf`) |
| `stop-local.ps1` | Gracefully stop recorded SYNAPSE PID | Stops process (`-WhatIf`, `-Confirm`) |
| `backup-synapse.ps1` | Create & verify Git bundle + SHA-256 manifest outside repo | Writes external backup (`-WhatIf`) |
| `restore-synapse.ps1` | Verify & clone a Git bundle into a new empty directory | Clones bundle (`-WhatIf`, `-Confirm`) |
