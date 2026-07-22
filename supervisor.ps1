# Timtu supervisor: keeps the process alive and safely rolls back self-edits.
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 as ANSI and breaks on
# non-ASCII characters, so keep all comments and strings ASCII.
#
# Rollback logic: on a successful start Timtu clears self_edit_pending_health in
# main(). So if the process crashes while that flag is still set, the post-self-edit
# code failed to boot -> reset to the last known-good commit.
# Owner profiles (multi-circuit): -Profile anna -> config.anna.json + data-anna/ etc.
# Empty profile = main owner (config.local.json, plain data/ - as always).
param([string]$Profile = "")
$Profile = $Profile.Trim().ToLower()

# Singleton PER PROFILE: two profiles may run side by side, but never two copies of one
# (two supervisors of one profile -> two node children fighting over timtu.lock).
$mtxName = if ($Profile) { "Local\TimtuSupervisor-$Profile" } else { "Local\TimtuSupervisor" }
$script:mtx = New-Object System.Threading.Mutex($false, $mtxName)
if (-not $script:mtx.WaitOne(0)) { Write-Output "[supervisor] another instance is already running - exit."; exit 0 }

# Resolve node from PATH first, then the standard per-user install location.
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe" }
$root  = $PSScriptRoot
$timtu = Join-Path $root "src\timtu.js"
$dataDirName = if ($Profile) { "data-$Profile" } else { "data" }
$db    = (Join-Path $root "$dataDirName\timtu.sqlite") -replace "\\", "/"
if ($Profile) { $env:TIMTU_PROFILE = $Profile } else { Remove-Item Env:TIMTU_PROFILE -ErrorAction SilentlyContinue }

function Get-Meta($key) {
  try { return (& $node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);const r=d.prepare('SELECT value FROM meta WHERE key=?').get(process.argv[2]);process.stdout.write(r&&r.value?r.value:'')" $db $key) }
  catch { return "" }
}
function Clear-PendingHealth {
  try { & $node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.prepare('UPDATE meta SET value=? WHERE key=?').run('','self_edit_pending_health')" $db } catch {}
}

# Watchdog: Timtu writes meta.last_heartbeat every poll iteration. If it stops updating
# while the process is still alive, the event loop is hung -> kill it so we restart fresh.
# (A plain WaitForExit never recovers a hung-but-alive process.)
$staleSec = 180

while ($true) {
  Write-Output ("[supervisor " + (Get-Date -Format 'HH:mm:ss') + "] starting Timtu...")
  $p = Start-Process -FilePath $node -ArgumentList "--no-warnings", $timtu -WorkingDirectory $root -NoNewWindow -PassThru
  # Give startup a grace period before watching the heartbeat.
  Start-Sleep -Seconds 30
  while (-not $p.HasExited) {
    Start-Sleep -Seconds 20
    if ($p.HasExited) { break }
    $hb = Get-Meta "last_heartbeat"
    if ($hb) {
      try {
        $hbTime = [datetime]::Parse($hb, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
        $age = ((Get-Date).ToUniversalTime() - $hbTime).TotalSeconds
        if ($age -gt $staleSec) {
          Write-Output ("[supervisor] heartbeat stale " + [int]$age + "s -> killing hung Timtu (pid " + $p.Id + ")")
          & taskkill /pid $p.Id /t /f | Out-Null
          break
        }
      } catch { }
    }
  }
  if (-not $p.HasExited) { $p.WaitForExit() }
  $code = $p.ExitCode
  Write-Output ("[supervisor] Timtu exited with code " + $code)

  if ($code -eq 42) { Write-Output "[supervisor] planned restart after self-edit."; Start-Sleep -Seconds 3; continue }

  $pending = Get-Meta "self_edit_pending_health"
  if ($pending) {
    $lastGood = Get-Meta "last_self_edit_commit"
    if ($lastGood) {
      Write-Output ("[supervisor] ROLLBACK self-edit #" + $pending + " -> git reset --hard " + $lastGood)
      & git -C $root reset --hard $lastGood
      Clear-PendingHealth
      Write-Output "[supervisor] rolled back, restarting previous code."
    }
  }
  Start-Sleep -Seconds 4
}
