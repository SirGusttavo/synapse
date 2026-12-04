<#
.SYNOPSIS
  Verifies SYNAPSE package dependencies and module dependency/cycle purity.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

Push-Location $RepoRoot
try {
  $pkgPath = Join-Path $RepoRoot 'package.json'
  if (-not (Test-Path $pkgPath)) {
    Write-Error "package.json not found at $pkgPath"
    exit 1
  }
  $pkg = Get-Content $pkgPath -Raw | ConvertFrom-Json
  $prodDeps = @($pkg.dependencies.PSObject.Properties.Name)
  $devDeps = @($pkg.devDependencies.PSObject.Properties.Name)

  Write-Host "Production dependencies ($($prodDeps.Count)): $($prodDeps -join ', ')"
  Write-Host "Dev dependencies ($($devDeps.Count)): $($devDeps -join ', ')"

  if (-not (Test-Path (Join-Path $RepoRoot 'node_modules'))) {
    Write-Error 'node_modules missing. Run: npm ci'
    exit 2
  }

  Write-Host 'Running architecture & cycle audit (scripts/audit-deps.mjs)...'
  & node (Join-Path $RepoRoot 'scripts\audit-deps.mjs')
  if ($LASTEXITCODE -ne 0) {
    Write-Error 'Architecture dependency audit failed.'
    exit $LASTEXITCODE
  }

  Write-Host 'Dependency and cycle check PASSED.' -ForegroundColor Green
  exit 0
} finally {
  Pop-Location
}
