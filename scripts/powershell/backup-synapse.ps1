<#
.SYNOPSIS
  Creates a verified Git bundle + state snapshot + SHA-256 manifest OUTSIDE the repository.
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

$resolvedRepo = (Resolve-Path $RepoRoot).Path.TrimEnd('\')
$resolvedOut = [System.IO.Path]::GetFullPath($OutputDir).TrimEnd('\')
if (
  $resolvedOut.Equals($resolvedRepo, [System.StringComparison]::OrdinalIgnoreCase) -or
  $resolvedOut.StartsWith("$resolvedRepo\", [System.StringComparison]::OrdinalIgnoreCase)
) {
  Write-Error 'Backup OutputDir MUST be outside the SYNAPSE repository directory.'
  exit 2
}

Push-Location $resolvedRepo
try {
  if ($PSCmdlet.ShouldProcess($resolvedOut, 'Create and verify SYNAPSE git bundle backup')) {
    New-Item -ItemType Directory -Force -Path $resolvedOut | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $bundlePath = Join-Path $resolvedOut "synapse-backup-$stamp.bundle"
    $statePath = Join-Path $resolvedOut "git-state-$stamp.txt"
    $manifestPath = Join-Path $resolvedOut "manifest-$stamp.sha256.json"

    & git bundle create $bundlePath --all
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    & git bundle verify $bundlePath
    if ($LASTEXITCODE -ne 0) {
      Write-Error 'Backup verification (git bundle verify) FAILED.'
      exit $LASTEXITCODE
    }

    @(
      "TimestampUtc: $((Get-Date).ToUniversalTime().ToString('o'))"
      "Repository: $resolvedRepo"
      "Branch: $((& git branch --show-current).Trim())"
      "HEAD: $((& git rev-parse HEAD).Trim())"
      'Remotes:'
      (& git remote -v)
    ) | Set-Content -Path $statePath -Encoding UTF8

    $manifest = [pscustomobject]@{
      CreatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
      HeadCommit   = (& git rev-parse HEAD).Trim()
      Branch       = (& git branch --show-current).Trim()
      Files        = @(
        [pscustomobject]@{
          Name   = (Split-Path $bundlePath -Leaf)
          Sha256 = (Get-FileHash -Algorithm SHA256 -Path $bundlePath).Hash
          Bytes  = (Get-Item $bundlePath).Length
        },
        [pscustomobject]@{
          Name   = (Split-Path $statePath -Leaf)
          Sha256 = (Get-FileHash -Algorithm SHA256 -Path $statePath).Hash
          Bytes  = (Get-Item $statePath).Length
        }
      )
    }
    $manifest | ConvertTo-Json -Depth 5 | Set-Content -Path $manifestPath -Encoding UTF8
    Write-Host "Verified backup created in $resolvedOut" -ForegroundColor Green
  }
  exit 0
} finally {
  Pop-Location
}
