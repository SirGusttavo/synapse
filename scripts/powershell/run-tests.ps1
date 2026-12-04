<#
.SYNOPSIS
  Runs the SYNAPSE Vitest automated test suite with duration reporting.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = '',
  [string]$Filter = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

Push-Location $RepoRoot
try {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  if ([string]::IsNullOrWhiteSpace($Filter)) {
    Write-Host 'Running full SYNAPSE test suite (allow >= 180s)...' -ForegroundColor Cyan
    & npm test
  } else {
    Write-Host "Running filtered SYNAPSE tests: $Filter" -ForegroundColor Cyan
    & npx vitest run $Filter
  }
  $code = $LASTEXITCODE
  $sw.Stop()
  Write-Host "Test run finished in $([math]::Round($sw.Elapsed.TotalSeconds, 2))s with exit code $code."
  exit $code
} finally {
  Pop-Location
}
