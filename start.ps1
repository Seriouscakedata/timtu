# Start Timtu directly (no supervisor). ASCII-only: PS 5.1 reads .ps1 as ANSI.
# For production with auto-restart and self-edit rollback, use supervisor.ps1 instead.
# -Profile anna -> second-owner circuit (config.anna.json + data-anna/).
param([string]$Profile = "")
if ($Profile) { $env:TIMTU_PROFILE = $Profile.Trim().ToLower() } else { Remove-Item Env:TIMTU_PROFILE -ErrorAction SilentlyContinue }
# Resolve node from PATH first, then the standard per-user install location.
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe" }
$timtu = Join-Path $PSScriptRoot "src\timtu.js"

if (-not (Test-Path $node)) { Write-Error ("node.exe not found: " + $node); exit 1 }

chcp 65001 | Out-Null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Write-Output ("Starting Timtu (" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ")...")
& $node --no-warnings $timtu
