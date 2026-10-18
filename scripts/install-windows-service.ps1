# MittiGrid v0.7 -- Windows auto-start installer (first-class agent on Windows).
#
# What this does, in plain words:
#   1. finds Node.js on this PC and checks the version (MittiGrid needs 20+)
#   2. asks TWO questions: where is the coordinator, and what is the grid
#      token (the secret the coordinator printed when it first started)
#   3. checks the coordinator answers (a warning if not -- the agent retries
#      forever anyway, so a sleeping laptop does not block the install)
#   4. registers a Windows Task Scheduler task named "MittiGrid Agent" that
#      starts the tray icon at logon; the tray starts the agent hidden
#   5. starts it right now, so the device joins immediately -- no reboot needed
#
# After this, the PC joins the grid at every logon with no terminal open.
# The agent keeps running while the PC is locked; after a reboot it re-joins
# when you log on. Undo everything with the -Remove switch.
#
# Run it (from the mittigrid folder):
#   powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1
# Take it off the grid:
#   powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1 -Remove
#
# Manual CLI use is the same command as always, with the token added:
#   node agent.js --token <secret>

param(
  # Coordinator/dashboard address, like http://192.168.1.5:7400
  [string]$CoordUrl = "",

  # The agent's name on the dashboard. Default: this computer's name --
  # stable across reboots, so the dashboard shows one device, not a new row
  # for every boot.
  [string]$Name = $env:COMPUTERNAME,

  # The grid secret (v0.7). When empty the installer looks for
  # state\grid-secret on this PC, then asks.
  [string]$Token = "",

  # Full path to node.exe. Found automatically when left empty.
  [string]$NodeExe = "",

  # Undo the install: removes the scheduled task and stops tray + agent.
  [switch]$Remove
)

$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $PSScriptRoot
$TrayScript = Join-Path $PSScriptRoot "mittigrid-tray.ps1"
$LogDir = Join-Path $RepoDir "logs"
$TaskName = "MittiGrid Agent"

# The tray finds the agent two ways: its pid file, and this command-line mark.
# Keeping the mark in one place (the tray script) keeps them in sync.
$TrayCommandLineMark = "*mittigrid-tray.ps1*"
$AgentCommandLineMark = "*agent.js*--windows-service*"

function Stop-MatchingProcesses([string]$nodeFilter, [string]$powershellFilter) {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -like $nodeFilter } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -like $powershellFilter } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Remove) {
  Write-Host "Removing MittiGrid auto-start..."
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Stop-MatchingProcesses $AgentCommandLineMark $TrayCommandLineMark
  Remove-Item (Join-Path $LogDir "agent.pid") -Force -ErrorAction SilentlyContinue
  Write-Host ""
  Write-Host "Done. The task, the tray icon and the agent are gone."
  Write-Host "The log files stay in logs\ (delete that folder if you want)."
  Write-Host "Manual use is unchanged: node agent.js"
  exit 0
}

# ---- [1/5] find Node.js ------------------------------------------------------

Write-Host "[1/5] looking for Node.js..."
if (-not $NodeExe) {
  $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCommand) {
    Write-Host "STOP: node.exe was not found on this PC."
    Write-Host "Install Node.js 20 or newer from https://nodejs.org, then run me again."
    exit 1
  }
  $NodeExe = $nodeCommand.Source
}

$nodeVersion = (& $NodeExe --version 2>$null | Select-Object -First 1)
if (-not $nodeVersion) {
  Write-Host "STOP: $NodeExe did not answer --version. Is that really node.exe?"
  exit 1
}
$nodeMajor = [int]($nodeVersion -replace '^v', '' -replace '\..*$', '')
if ($nodeMajor -lt 20) {
  Write-Host "STOP: MittiGrid needs Node 20 or newer; this PC has $nodeVersion."
  exit 1
}
Write-Host "      node $nodeVersion at $NodeExe"

if (-not (Test-Path (Join-Path $RepoDir "agent.js"))) {
  Write-Host "STOP: I cannot find agent.js in $RepoDir -- run me from the mittigrid folder."
  exit 1
}
if (-not (Test-Path $TrayScript)) {
  Write-Host "STOP: I cannot find scripts\mittigrid-tray.ps1 next to me."
  exit 1
}

# ---- [2/5] ask the two questions ----------------------------------------------

Write-Host "[2/5] where is the coordinator?"
Write-Host "      On the PC running 'node coordinator.js' the dashboard opens at"
Write-Host "      http://localhost:7400 -- but from OTHER machines you need that"
Write-Host "      PC's IP instead, like http://192.168.1.5:7400 (run: ipconfig)."
if (-not $CoordUrl) {
  $CoordUrl = Read-Host "      Coordinator address (Enter = this PC)"
}
if (-not $CoordUrl) { $CoordUrl = "http://localhost:7400" }
# Be forgiving, exactly like the phone onboarding: add http:// and :7400.
if ($CoordUrl -notmatch '^https?://') { $CoordUrl = "http://$CoordUrl" }
if ($CoordUrl -notmatch ':\d+$') { $CoordUrl = "$CoordUrl`:7400" }
$CoordUrl = $CoordUrl.TrimEnd('/')
Write-Host "      -> the agent will join: $CoordUrl"

# v0.7: a protected grid needs its secret before an agent can join.
if (-not $Token) {
  $secretFile = Join-Path $RepoDir "state\grid-secret"
  if (Test-Path $secretFile) {
    $Token = (Get-Content $secretFile -TotalCount 1).Trim()
    if ($Token) { Write-Host "      found a grid secret on this PC (state\grid-secret) - using it." }
  }
}
if (-not $Token) {
  Write-Host "      Every MittiGrid is protected by a grid secret. The computer"
  Write-Host "      running the coordinator printed it the first time it started,"
  Write-Host "      and keeps it in state\grid-secret."
  $Token = Read-Host "      Grid token (Enter = I do not have it yet)"
  $Token = $Token.Trim()
}
if ($Token) {
  Write-Host "      -> grid token: set ($($Token.Length) characters)"
} else {
  Write-Host "      WARNING: no grid token - the agent will be rejected until you"
  Write-Host "      re-run this installer with -Token <secret>."
}

# ---- [3/5] reachability check (warm warning, never a stop) ---------------------

Write-Host "[3/5] checking the coordinator answers..."
try {
  Invoke-WebRequest "$CoordUrl/status.json" -TimeoutSec 5 -UseBasicParsing | Out-Null
  Write-Host "      reachable."
} catch {
  Write-Host "      WARNING: no answer right now ($($_.Exception.Message))."
  Write-Host "      Fine if it is another PC, asleep or offline -- the agent keeps"
  Write-Host "      trying every 3 seconds once it runs."
}

# ---- [4/5] register the task --------------------------------------------------

Write-Host "[4/5] registering the Task Scheduler task '$TaskName' (starts at logon)..."
# Why Register-ScheduledTask instead of schtasks: both are the same Windows
# Task Scheduler, but schtasks' /tr eats quotes on paths with spaces, which
# breaks installs into folders like C:\a b\mittigrid. No npm dependency either
# way -- this cmdlet ships with Windows.
$currentUser = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute `
  "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument (
  '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -CoordUrl "{1}" -Name "{2}" -NodeExe "{3}" -Token "{4}"' -f
  $TrayScript, $CoordUrl, $Name, $NodeExe, $Token)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
# ExecutionTimeLimit 0 = no limit (the 3-day default would silently kill the
# tray); batteries are fine (this is exactly the drawer laptop's job); one
# instance at a time; a crashed tray retries quietly.
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Settings $settings -Force -Description `
  "MittiGrid agent: joins the grid at logon via the tray (agent runs hidden)." | Out-Null
Write-Host "      task registered for $currentUser"

# ---- [5/5] start it right now -------------------------------------------------

Write-Host "[5/5] starting the tray + agent now..."
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 7
$agentUp = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like $AgentCommandLineMark }
if ($agentUp) {
  Write-Host "      agent is running hidden (pid $($agentUp.ProcessId))."
} else {
  Write-Host "      agent did not appear yet -- it may still be starting; look at the"
  Write-Host "      tray icon (MittiGrid agent - running/stopped) in a few seconds."
}

Write-Host ""
Write-Host "Done. How to check it:"
Write-Host "  - a small icon sits next to the clock: that is your agent, with a"
Write-Host "    right-click menu (dashboard, grid chat, start/stop, log);"
Write-Host "  - the device should now be under AGENTS on $CoordUrl"
Write-Host "  - after a REBOOT it re-joins on its own at logon -- no terminal open;"
Write-Host "  - to take this PC off the grid:"
Write-Host "      powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1 -Remove"
Write-Host "  - manual runs need the token too: node agent.js --token <secret>"
