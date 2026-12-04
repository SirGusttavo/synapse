<#
.SYNOPSIS
  Runs SYNAPSE static integrity checks: typecheck, lint, architecture audit, and optional build.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = '',
  [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

Push-Location $RepoRoot
try {
  $steps = @(
    @{ Name = 'typecheck'; Cmd = { npm run typecheck } },
    @{ Name = 'lint'; Cmd = { npm run lint } },
    @{ Name = 'audit-deps'; Cmd = { node scripts/audit-deps.mjs } }
  )
  if (-not $SkipBuild) {
    $steps += @{ Name = 'build'; Cmd = { npm run build } }
  }

  foreach ($step in $steps) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    Write-Host ">>> Running $($step.Name)..." -ForegroundColor Cyan
    & $step.Cmd
    $code = $LASTEXITCODE
    $sw.Stop()
    if ($code -ne 0) {
      Write-Error "Step '$($step.Name)' failed with exit code $code after $([math]::Round($sw.Elapsed.TotalSeconds, 2))s."
      exit $code
    }
    Write-Host "<<< $($step.Name) PASSED in $([math]::Round($sw.Elapsed.TotalSeconds, 2))s." -ForegroundColor Green
  }
  exit 0
} finally {
  Pop-Location
}
