# Restart production Timtu onto the latest on-disk version. ASCII-only (PS 5.1).
# If a supervisor is running, killing node is enough (it respawns fresh code).
# Otherwise this starts a detached supervisor that survives this shell.
$root = "C:\timtu"

Write-Output "[restart] stopping Timtu node processes..."
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'timtu\\src\\timtu.js' } |
  ForEach-Object { Write-Output ("[restart] kill node pid " + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

if (Test-Path "$root\data\timtu.lock") { Remove-Item "$root\data\timtu.lock" -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 5

$up = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'timtu\\src\\timtu.js' }
if ($up) {
  Write-Output "[restart] supervisor respawned Timtu on fresh code."
} else {
  Write-Output "[restart] no supervisor detected, starting one detached."
  Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", "$root\supervisor.ps1" -WorkingDirectory $root
}
Write-Output "[restart] done."
