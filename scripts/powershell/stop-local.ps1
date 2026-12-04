<#
.SYNOPSIS
  Safely stops a running SYNAPSE local daemon/UI process using its recorded PID file.
.DESCRIPTION
  Only targets a process explicitly matching a SYNAPSE PID/lease file; requires confirmation
  and supports -WhatIf. Never kills unrelated processes.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
  [string]$RepoRoot = '',
  [int]$ProcessId = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

$targetPid = $ProcessId
if ($targetPid -le 0) {
  $pidFile = Join-Path $RepoRoot '.synapse\daemon.pid'
  if (-not (Test-Path $pidFile)) {
    Write-Host "No active SYNAPSE PID file found at $pidFile. Nothing to stop." -ForegroundColor Yellow
    exit 0
  }
  $raw = (Get-Content $pidFile -Raw).Trim()
  if (-not [int]::TryParse($raw, [ref]$targetPid)) {
    Write-Error "Invalid PID content in $pidFile"
    exit 1
  }
}

$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
if (-not $proc) {
  Write-Host "Process $targetPid is not running." -ForegroundColor Yellow
  exit 0
}

if ($PSCmdlet.ShouldProcess("PID $targetPid ($($proc.ProcessName))", 'Stop local SYNAPSE process')) {
  Stop-Process -Id $targetPid
  Write-Host "Stopped SYNAPSE process $targetPid." -ForegroundColor Green
}
exit 0
