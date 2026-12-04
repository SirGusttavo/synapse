<#
.SYNOPSIS
  Starts the SYNAPSE local workspace UI/API strictly on 127.0.0.1 (loopback only).
.DESCRIPTION
  Never binds beyond 127.0.0.1, never registers startup tasks, and supports -WhatIf.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$RepoRoot = '',
  [ValidateRange(1024, 65535)]
  [int]$Port = 4789,
  [switch]$NoOpenBrowser
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

Push-Location $RepoRoot
try {
  $argsList = @('run', 'dev', '--', 'ui', '--port', "$Port")
  if ($NoOpenBrowser) {
    $argsList += '--no-open'
  }
  $target = "SYNAPSE LocalApiServer at http://127.0.0.1:$Port"
  if ($PSCmdlet.ShouldProcess($target, 'Start loopback-only local server')) {
    Write-Host "Starting $target ..." -ForegroundColor Cyan
    & npm @argsList
    exit $LASTEXITCODE
  }
  exit 0
} finally {
  Pop-Location
}
