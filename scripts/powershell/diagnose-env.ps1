<#
.SYNOPSIS
  Non-destructive Windows environment diagnostic for SYNAPSE.
.DESCRIPTION
  Checks required runtimes (Node.js, npm, Git, PowerShell) and optional local tools
  (Ollama, FFmpeg, FFprobe, Whisper, Chrome/Edge) without modifying system settings
  or installing any packages.
#>
[CmdletBinding()]
param(
  [switch]$AsJson
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-ToolStatus {
  param([string]$Name, [string]$Command, [string[]]$VersionArgs = @('--version'))
  $cmd = Get-Command $Command -ErrorAction SilentlyContinue
  if (-not $cmd) {
    return [pscustomobject]@{
      Name      = $Name
      Available = $false
      Path      = $null
      Version   = $null
    }
  }
  $ver = $null
  try {
    $out = & $cmd.Source @VersionArgs 2>&1 | Select-Object -First 1
    $ver = "$out".Trim()
  } catch {
    $ver = 'detected'
  }
  return [pscustomobject]@{
    Name      = $Name
    Available = $true
    Path      = $cmd.Source
    Version   = $ver
  }
}

$required = @(
  (Get-ToolStatus -Name 'Node.js' -Command 'node' -VersionArgs @('--version')),
  (Get-ToolStatus -Name 'npm' -Command 'npm' -VersionArgs @('--version')),
  (Get-ToolStatus -Name 'Git' -Command 'git' -VersionArgs @('--version')),
  (Get-ToolStatus -Name 'PowerShell' -Command 'powershell' -VersionArgs @('-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'))
)

$optional = @(
  (Get-ToolStatus -Name 'PowerShell 7 (pwsh)' -Command 'pwsh' -VersionArgs @('--version')),
  (Get-ToolStatus -Name 'Python' -Command 'python' -VersionArgs @('--version')),
  (Get-ToolStatus -Name 'Ollama' -Command 'ollama' -VersionArgs @('--version')),
  (Get-ToolStatus -Name 'FFmpeg' -Command 'ffmpeg' -VersionArgs @('-version')),
  (Get-ToolStatus -Name 'FFprobe' -Command 'ffprobe' -VersionArgs @('-version')),
  (Get-ToolStatus -Name 'Whisper CLI' -Command 'whisper' -VersionArgs @('--help'))
)

$missingRequired = @($required | Where-Object { -not $_.Available })
$report = [pscustomobject]@{
  TimestampUtc    = (Get-Date).ToUniversalTime().ToString('o')
  OS              = [System.Environment]::OSVersion.VersionString
  PowerShellHost  = $PSVersionTable.PSVersion.ToString()
  Required        = $required
  Optional        = $optional
  AllRequiredOk   = ($missingRequired.Count -eq 0)
  OptionalNotes   = @(
    'Missing optional binaries (Ollama, FFmpeg, Whisper) are NOT auto-installed; SYNAPSE falls back cleanly.'
  )
}

if ($AsJson) {
  $report | ConvertTo-Json -Depth 5
} else {
  Write-Host '=== SYNAPSE Environment Diagnostics ===' -ForegroundColor Cyan
  Write-Host "`nRequired tools:"
  $required | Format-Table Name, Available, Version -AutoSize
  Write-Host "Optional tools (fallback supported when absent):"
  $optional | Format-Table Name, Available, Version -AutoSize
}

if (-not $report.AllRequiredOk) {
  exit 1
}
exit 0
