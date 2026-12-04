<#
.SYNOPSIS
  Safely verifies and restores a SYNAPSE Git bundle into a NEW empty directory.
.DESCRIPTION
  Never performs destructive resets on an existing working tree. Verifies the bundle
  before cloning into TargetDir and requires confirmation (-Confirm / -WhatIf).
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [Parameter(Mandatory = $true)]
  [string]$BundlePath,
  [Parameter(Mandatory = $true)]
  [string]$TargetDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $BundlePath)) {
  Write-Error "Bundle file not found: $BundlePath"
  exit 1
}

$resolvedTarget = [System.IO.Path]::GetFullPath($TargetDir)
if ((Test-Path $resolvedTarget) -and ((Get-ChildItem -Force $resolvedTarget | Measure-Object).Count -gt 0)) {
  Write-Error "TargetDir '$resolvedTarget' already exists and is non-empty. Choose an empty destination."
  exit 2
}

Write-Host "Verifying bundle integrity: $BundlePath ..." -ForegroundColor Cyan
& git bundle verify $BundlePath
if ($LASTEXITCODE -ne 0) {
  Write-Error 'Bundle integrity verification FAILED.'
  exit $LASTEXITCODE
}

if ($PSCmdlet.ShouldProcess($resolvedTarget, "Clone verified SYNAPSE bundle '$BundlePath'")) {
  & git clone $BundlePath $resolvedTarget
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  Write-Host "Bundle safely restored to: $resolvedTarget" -ForegroundColor Green
}
exit 0
