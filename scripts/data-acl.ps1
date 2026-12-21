# Who can read Commons's history and keys? Lists the access on the data directory, the backup directory and the key files; -Apply tightens it.
# Dry run by default. Never touches BitLocker: it only reports its status (turning it on is yours: Settings > Privacy & security > Device encryption / BitLocker).
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\data-acl.ps1                      (report)
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\data-acl.ps1 -BackupDir D:\b -Apply
param(
  [string]$DataDir = "",   # default: the data_dir line of commons.yaml (only that line is read), else ~\.commons
  [string]$BackupDir = "",
  [string[]]$Files = @(),
  [switch]$Apply,
  [switch]$Force   # -Apply anyway when the "Commons serve" task runs as another account
)
$ErrorActionPreference = "Stop"
$repo = Split-Path $PSScriptRoot -Parent
if (-not $DataDir) {
  $line = Select-String -Path (Join-Path $repo "commons.yaml") -Pattern '^data_dir:\s*(\S+)' -ErrorAction SilentlyContinue | Select-Object -First 1
  $raw = if ($line) { $line.Matches[0].Groups[1].Value.Trim("'", '"') } else { "~/.commons" }
  $DataDir = if ($raw -match '^~') { Join-Path $env:USERPROFILE ($raw -replace '^~[/\\]?', '') } else { [IO.Path]::GetFullPath((Join-Path $repo $raw)) }
}
if (-not $Files.Count) { $Files = @((Join-Path $repo ".env"), (Join-Path $repo "commons.yaml"), (Join-Path $DataDir "dashboard.token")) }
$dirs = @($DataDir); if ($BackupDir) { $dirs += $BackupDir }
$me = "$env:USERDOMAIN\$env:USERNAME"
# well-known SIDs, so the script works on any Windows language
$keep = @($me, "*S-1-5-18", "*S-1-5-32-544")          # you, SYSTEM, Administrators: Defender and backup tools need the last two
$drop = @("*S-1-5-32-545", "*S-1-5-11", "*S-1-1-0")   # Users, Authenticated Users, Everyone

function Show-Acl([string]$p) {
  Write-Host "  $p"
  (& icacls $p) | Where-Object { $_ -and $_ -notmatch "^Successfully" } | ForEach-Object { Write-Host "    $($_.Trim())" }
}
function Show-BitLocker([string]$p) {
  $drive = Split-Path (Resolve-Path $p).Path -Qualifier
  $v = try { Get-BitLockerVolume -MountPoint $drive -ErrorAction Stop 2>$null } catch { $null }
  if ($v) { Write-Host "  BitLocker on ${drive}: $($v.ProtectionStatus) ($($v.VolumeStatus))" }
  else { Write-Host "  BitLocker on ${drive}: unknown, check manually (the cmdlet needs an administrator)" }
}

$task = Get-ScheduledTask -TaskName "Commons serve" -ErrorAction SilentlyContinue
$blocked = $false
if ($task) {
  $who = [string]$task.Principal.UserId
  if ($who -and ($who -ne $env:USERNAME) -and ($who -ne $me)) {
    Write-Host "WARNING: the task 'Commons serve' runs as '$who', not as you; tightening would lock it out." -ForegroundColor Yellow
    $blocked = -not $Force
  }
}

$targets = @()
foreach ($d in $dirs) { if (Test-Path -LiteralPath $d -PathType Container) { $targets += [pscustomobject]@{ Path = $d; Dir = $true } } else { Write-Host "skip (not found): $d" } }
foreach ($f in $Files) { if (Test-Path -LiteralPath $f -PathType Leaf) { $targets += [pscustomobject]@{ Path = $f; Dir = $false } } else { Write-Host "skip (not found): $f" } }
if (-not $targets.Count) { Write-Host "nothing to do"; exit 0 }

Write-Host "`nBefore:"
foreach ($t in $targets) { Show-Acl $t.Path }
Show-BitLocker $targets[0].Path

if (-not $Apply) { Write-Host "`nDry run: nothing changed. Add -Apply to leave only you, SYSTEM and Administrators on these paths."; exit 0 }
if ($blocked) { Write-Host "`nRefused: see the warning above (use -Force to apply anyway)." -ForegroundColor Red; exit 1 }

foreach ($t in $targets) {
  # a directory's list is inherited by commons.db, its -wal and -shm (SQLite recreates them) and every later file; files are set one by one only when listed
  $perm = if ($t.Dir) { "(OI)(CI)F" } else { "F" }
  $grants = $keep | ForEach-Object { "${_}:$perm" }
  & icacls $t.Path /inheritance:r /grant:r $grants /remove:g $drop | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Host "icacls failed on $($t.Path)" -ForegroundColor Red; exit 1 }
}
Write-Host "`nAfter:"
foreach ($t in $targets) { Show-Acl $t.Path }
