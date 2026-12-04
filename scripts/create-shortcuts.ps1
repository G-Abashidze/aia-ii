<#
.SYNOPSIS
  Creates (or removes) Desktop and Start Menu shortcuts for the portable AIA II app
  (the zip / release\win-unpacked). Not needed with the installer, which makes its own.

.DESCRIPTION
  Uses WScript.Shell COM, so nothing needs to be installed. The shortcut targets the
  unmodified "AIA II.exe" and takes its icon from resources\icon.ico.

.PARAMETER AppDir
  Folder containing "AIA II.exe". Defaults to this script's folder when the script sits
  next to the exe, otherwise to ..\release\win-unpacked.

.PARAMETER DesktopDir
  Where to put the Desktop shortcut. Defaults to the current user's Desktop.

.PARAMETER StartMenuDir
  Where to put the Start Menu shortcut. Defaults to the current user's Start Menu\Programs.

.PARAMETER Remove
  Delete the shortcuts instead of creating them.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File create-shortcuts.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File create-shortcuts.ps1 -Remove
#>
[CmdletBinding()]
param(
  [string]$AppDir,
  [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
  [string]$StartMenuDir = (Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs'),
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$ProductName = 'AIA II'
$ExeName = "$ProductName.exe"

if (-not $AppDir) {
  if (Test-Path -LiteralPath (Join-Path $PSScriptRoot $ExeName)) {
    $AppDir = $PSScriptRoot
  } else {
    $AppDir = Join-Path (Split-Path $PSScriptRoot -Parent) "release\win-unpacked"
  }
}

$links = @(
  (Join-Path $DesktopDir "$ProductName.lnk"),
  (Join-Path $StartMenuDir "$ProductName.lnk")
)

if ($Remove) {
  foreach ($lnk in $links) {
    if (Test-Path -LiteralPath $lnk) {
      Remove-Item -LiteralPath $lnk -Force
      Write-Host "Removed $lnk"
    } else {
      Write-Host "Not present: $lnk"
    }
  }
  return
}

$AppDir = (Resolve-Path -LiteralPath $AppDir).Path
$exe = Join-Path $AppDir $ExeName
if (-not (Test-Path -LiteralPath $exe)) { throw "Cannot find $exe. Run 'npm run dist' first or pass -AppDir." }
$icon = Join-Path $AppDir 'resources\icon.ico'
if (-not (Test-Path -LiteralPath $icon)) { $icon = $exe }

$shell = New-Object -ComObject WScript.Shell
try {
  foreach ($lnk in $links) {
    $dir = Split-Path $lnk -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $s = $shell.CreateShortcut($lnk)
    $s.TargetPath = $exe
    $s.WorkingDirectory = $AppDir
    $s.IconLocation = "$icon,0"
    $s.Description = $ProductName
    $s.Save()
    Write-Host "Created $lnk"
  }
} finally {
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell)
}
