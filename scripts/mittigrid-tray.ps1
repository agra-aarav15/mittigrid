# MittiGrid v0.7 -- Windows tray icon + agent supervisor.
#
# What this does, in plain words:
#   - shows a small icon next to the clock so anyone can SEE that MittiGrid
#     is running on this PC (no terminal left open, nothing hidden);
#   - when it starts (at logon, via Task Scheduler) it starts the MittiGrid
#     agent hidden -- `node agent.js --windows-service` -- unless one is
#     already running;
#   - v0.7: it passes the grid secret through as --token, so a protected
#     grid keeps working after every reboot;
#   - and its menu lets anyone start/stop the agent, open the coordinator's
#     dashboard, open grid chat, or read the agent log -- no terminal needed.
#
# The schedule + one-question install lives in scripts\install-windows-service.
# This script is Windows built-ins only: PowerShell + the WinForms that ship
# with Windows. No npm dependency, no extra download.

param(
  # Where the coordinator lives (the dashboard URL). Default: this PC.
  [string]$CoordUrl = "http://localhost:7400",

  # The agent's name on the dashboard. Default: this computer's name.
  [string]$Name = $env:COMPUTERNAME,

  # Full path to node.exe. The installer passes the absolute path it found,
  # so the tray works at logon even if node is not on the system PATH.
  [string]$NodeExe = "node",

  # v0.7: the grid secret. When set, the agent is started with --token.
  [string]$Token = ""
)

$ErrorActionPreference = "Stop"

# Folders: this script lives in <repo>\scripts, the agent in <repo>.
$RepoDir = Split-Path -Parent $PSScriptRoot
$LogDir  = Join-Path $RepoDir "logs"
$LogPath = Join-Path $LogDir "agent.log"

# One icon per PC, no matter how the task fires it (a logon + a restart
# race, or a manual double-click should never end in two icons in the tray).
# The narrow '-WindowStyle Hidden -File' mark only matches task-launched
# copies, never a random other powershell that happens to mention this file.
$liveInstance = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
  Where-Object { $_.ProcessId -ne $PID -and `
    $_.CommandLine -like '*-WindowStyle Hidden -File*mittigrid-tray.ps1*' } |
  Select-Object -First 1
if ($liveInstance) {
  Write-Host "MittiGrid tray is already running (pid $($liveInstance.ProcessId)) - this copy steps out."
  exit 0
}

# ---- how we find a running agent --------------------------------------------

# The agent writes its pid to logs\agent.pid. After a force-kill that file can
# go stale, so as a second way we look for a node process whose command line
# contains "agent.js --windows-service" (never touches unrelated node apps).
function Find-AgentProcess {
  $pidFile = Join-Path $LogDir "agent.pid"
  if (Test-Path $pidFile) {
    $candidate = (Get-Content $pidFile -TotalCount 1 -ErrorAction SilentlyContinue)
    if ($candidate -match '^\d+$') {
      $proc = Get-Process -Id ([int]$candidate) -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq "node") { return $proc }
    }
  }
  $proc = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -like "*agent.js*--windows-service*" } |
    Select-Object -First 1
  if ($proc) { return (Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue) }
  return $null
}

function Start-Agent {
  if (Find-AgentProcess) { return }
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
  # v0.7: the grid secret rides along as --token when the installer gave us one.
  $tokenArg = ""
  if ($Token) { $tokenArg = "--token `"$Token`"" }
  # -WindowStyle Hidden: the agent runs with no terminal window at all.
  Start-Process -FilePath $NodeExe -WorkingDirectory $RepoDir -WindowStyle Hidden `
    -ArgumentList "`"$RepoDir\agent.js`" --windows-service --coord `"$CoordUrl`" --name `"$Name`" $tokenArg"
}

function Stop-Agent {
  $proc = Find-AgentProcess
  if ($proc) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  # A force-kill bypasses the agent's own exit cleanup, so drop its pid file
  # here -- otherwise the next Find-AgentProcess would stumble on it.
  Remove-Item (Join-Path $LogDir "agent.pid") -Force -ErrorAction SilentlyContinue
}

# ---- the tray icon -----------------------------------------------------------

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$trayIcon = New-Object System.Windows.Forms.NotifyIcon
# A stock Windows icon -- grey-on-transparent, in keeping with the monochrome UI.
$trayIcon.Icon = [System.Drawing.SystemIcons]::Application
$trayIcon.Visible = $true
$trayIcon.Text = "MittiGrid agent - starting"

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$openDashboardItem = New-Object System.Windows.Forms.ToolStripMenuItem "Open dashboard"
$openDashboardItem.Add_Click({ param($s, $e) Start-Process $CoordUrl })
$menu.Items.Add($openDashboardItem) | Out-Null

$openChatItem = New-Object System.Windows.Forms.ToolStripMenuItem "Open grid chat"
$openChatItem.Add_Click({ param($s, $e) Start-Process ($CoordUrl.TrimEnd("/") + "/chat") })
$menu.Items.Add($openChatItem) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$startItem = New-Object System.Windows.Forms.ToolStripMenuItem "Start agent"
$startItem.Add_Click({
  param($s, $e)
  try { Start-Agent } catch { $trayIcon.Text = "MittiGrid: start failed ($($_.Exception.Message))" }
})
$stopItem = New-Object System.Windows.Forms.ToolStripMenuItem "Stop agent"
$stopItem.Add_Click({
  param($s, $e)
  try { Stop-Agent } catch { $trayIcon.Text = "MittiGrid: stop failed ($($_.Exception.Message))" }
})
$menu.Items.Add($startItem) | Out-Null
$menu.Items.Add($stopItem) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$viewLogItem = New-Object System.Windows.Forms.ToolStripMenuItem "View agent log"
$viewLogItem.Add_Click({
  param($s, $e)
  if (Test-Path $LogPath) { Start-Process notepad.exe $LogPath }
})
$menu.Items.Add($viewLogItem) | Out-Null

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem "Exit tray"
$exitItem.Add_Click({
  param($s, $e)
  # Leaving the grid? Use "Stop agent" above. "Exit tray" only closes the
  # icon; the agent keeps running and the icon returns at next logon.
  $trayIcon.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
$menu.Items.Add($exitItem) | Out-Null

$trayIcon.ContextMenuStrip = $menu

# ---- keep the tooltip honest -------------------------------------------------

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000 # seconds are enough; this is a status light, not a gauge
$timer.Add_Tick({
  $proc = Find-AgentProcess
  if ($proc) {
    $trayIcon.Text = "MittiGrid agent - running (pid $($proc.Id))"
    $startItem.Enabled = $false
    $stopItem.Enabled = $true
  } else {
    $trayIcon.Text = "MittiGrid agent - stopped"
    $startItem.Enabled = $true
    $stopItem.Enabled = $false
  }
})
$timer.Start()

# The boot path: at logon, make sure the agent runs (pid file from a previous
# boot is stale, and the test above already saw that).
Start-Agent

# Keep the icon alive until "Exit tray".
[System.Windows.Forms.Application]::Run()
