<#
.SYNOPSIS
  Read-only Git repository state inspector for SYNAPSE continuity.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = '',
  [switch]$FetchRemote
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

Push-Location $RepoRoot
try {
  if ($FetchRemote) {
    Write-Host 'Fetching origin...'
    & git fetch origin
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }

  $branch = (& git branch --show-current).Trim()
  $head = (& git rev-parse HEAD).Trim()
  $statusLines = @(& git status --short)
  $aheadBehind = (& git rev-list --left-right --count origin/main...HEAD 2>$null)

  Write-Host '=== SYNAPSE Git Check ===' -ForegroundColor Cyan
  Write-Host "Repository : $RepoRoot"
  Write-Host "Branch     : $branch"
  Write-Host "HEAD       : $head"
  Write-Host "vs origin/main (behind / ahead): $aheadBehind"
  Write-Host "Dirty files: $($statusLines.Count)"

  if ($branch -eq 'main') {
    Write-Warning 'Currently on main branch. Never push directly to main; use a handoff or feature branch.'
  }

  if ($statusLines.Count -gt 0) {
    $statusLines | ForEach-Object { Write-Host "  $_" }
  } else {
    Write-Host 'Working tree is clean.' -ForegroundColor Green
  }

  exit 0
} finally {
  Pop-Location
}
