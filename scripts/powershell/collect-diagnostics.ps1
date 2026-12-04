<#
.SYNOPSIS
  Collects redacted diagnostics JSON into an output directory without reading .env or database secrets.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$RepoRoot = '',
  [Parameter(Mandatory = $true)]
  [string]$OutputDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

Push-Location $RepoRoot
try {
  $resolvedOut = [System.IO.Path]::GetFullPath($OutputDir)
  if ($PSCmdlet.ShouldProcess($resolvedOut, 'Write redacted SYNAPSE diagnostics snapshot')) {
    New-Item -ItemType Directory -Force -Path $resolvedOut | Out-Null
    $envJson = & (Join-Path $PSScriptRoot 'diagnose-env.ps1') -AsJson
    $auditJson = & node (Join-Path $RepoRoot 'scripts\audit-deps.mjs')
    $gitSummary = [pscustomobject]@{
      Branch = (& git branch --show-current).Trim()
      Head   = (& git rev-parse HEAD).Trim()
      Status = @(& git status --short)
    }

    $bundle = [pscustomobject]@{
      CollectedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
      Environment    = ($envJson | ConvertFrom-Json)
      Architecture   = ($auditJson | ConvertFrom-Json)
      Git            = $gitSummary
      Note           = 'Secrets, .env values, and SQLite database files are intentionally excluded.'
    }

    $outFile = Join-Path $resolvedOut 'synapse-diagnostics.json'
    $bundle | ConvertTo-Json -Depth 8 | Set-Content -Path $outFile -Encoding UTF8
    Write-Host "Diagnostics written to: $outFile" -ForegroundColor Green
  }
  exit 0
} finally {
  Pop-Location
}
