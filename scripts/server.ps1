# Video to Prompt — background server for Windows (no console window).
#
#   server.ps1 open      start if needed, then open http://localhost:3000 in the browser (desktop shortcut)
#   server.ps1 start     start if needed (used at Windows sign-in)
#   server.ps1 stop      stop it
#   server.ps1 restart   stop, then start
#   server.ps1 status    say whether it's running
#
# Runs the production server (`next start`), which starts instantly and uses less memory than `pnpm dev`.
# If the code changed since the last build, it rebuilds first (about 15 s). Logs: <project>\logs\.

param(
  [ValidateSet("open", "start", "stop", "restart", "status")]
  [string]$Action = "open"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Port = 3000
$Url = "http://localhost:$Port/"
$LogDir = Join-Path $Root "logs"
$ServerLog = Join-Path $LogDir "server.log"
$BuildLog = Join-Path $LogDir "build.log"
$NextBin = Join-Path $Root "node_modules\next\dist\bin\next"

function Show-Message([string]$Text, [int]$Icon = 64) {
  # 16 = error, 48 = warning, 64 = info. Only shown when something needs the user's attention.
  try { (New-Object -ComObject WScript.Shell).Popup($Text, 0, "Video to Prompt", $Icon) | Out-Null } catch { Write-Host $Text }
}

function Test-Up {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri $Url
    return $r.StatusCode -eq 200
  } catch {
    return $false
  }
}

function Get-ListenerPids {
  @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
}

function Start-Hidden([string]$CommandLine) {
  # cmd.exe does the log redirection, so the server keeps running after this script exits.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = "/d /s /c `"$CommandLine`""
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  return [System.Diagnostics.Process]::Start($psi)
}

function Test-NeedsBuild {
  $buildId = Join-Path $Root ".next\BUILD_ID"
  if (-not (Test-Path $buildId)) { return $true }
  $built = (Get-Item $buildId).LastWriteTimeUtc
  $files = @(Get-ChildItem -Path (Join-Path $Root "app") -Recurse -File)
  foreach ($name in @("package.json", "next.config.ts", "postcss.config.mjs", "tsconfig.json")) {
    $p = Join-Path $Root $name
    if (Test-Path $p) { $files += Get-Item $p }
  }
  $newest = $files | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
  return ($newest -and $newest.LastWriteTimeUtc -gt $built)
}

function Get-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { throw "Node.js isn't installed or isn't on PATH." }
  return $cmd.Source
}

function Start-Server {
  if (Test-Up) { return "already running" }
  if ((Get-ListenerPids).Count -gt 0) {
    throw "Port $Port is already used by another program. Stop it, or run: server.ps1 stop"
  }
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  $node = Get-Node
  if (Test-NeedsBuild) {
    $b = Start-Hidden "`"$node`" `"$NextBin`" build > `"$BuildLog`" 2>&1"
    $b.WaitForExit()
    if ($b.ExitCode -ne 0) { throw "Building the app failed. Details: $BuildLog" }
  }
  Add-Content -Path $ServerLog -Value "`r`n=== start $(Get-Date -Format s) ==="
  # -H 127.0.0.1: only this computer can open the app (not other devices on the network).
  Start-Hidden "`"$node`" `"$NextBin`" start -H 127.0.0.1 -p $Port >> `"$ServerLog`" 2>&1" | Out-Null
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Up) { return "started" }
  }
  throw "The server didn't answer after 45 s. Details: $ServerLog"
}

function Stop-Server {
  $stopped = 0
  foreach ($procId in Get-ListenerPids) {
    # Walk up from the process holding the port to the outermost Video to Prompt process (node / cmd / pnpm),
    # then end that whole tree. Only processes whose command line mentions next/pnpm are touched.
    $top = $procId
    $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$procId"
    while ($cur -and $cur.ParentProcessId) {
      $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($cur.ParentProcessId)"
      if (-not $parent -or $parent.CommandLine -notmatch "next|pnpm") { break }
      $top = $parent.ProcessId
      $cur = $parent
    }
    $own = Get-CimInstance Win32_Process -Filter "ProcessId=$top"
    if ($own -and $own.CommandLine -match "next|pnpm") {
      & taskkill.exe /PID $top /T /F | Out-Null
      $stopped++
    }
  }
  return $stopped
}

$mutex = New-Object System.Threading.Mutex($false, "Local\VideoToPromptServer")
try {
  switch ($Action) {
    "status" {
      if (Test-Up) { Write-Host "Video to Prompt is running at $Url (pid $((Get-ListenerPids) -join ', '))" } else { Write-Host "Video to Prompt is not running." }
    }
    "stop" {
      $n = Stop-Server
      Write-Host $(if ($n) { "Stopped Video to Prompt." } else { "Video to Prompt wasn't running." })
    }
    default {
      if ($Action -eq "restart") { Stop-Server | Out-Null; Start-Sleep -Seconds 1 }
      # A second click while the first is still starting just waits for it.
      if ($mutex.WaitOne(0)) {
        try { Start-Server | Out-Null } finally { $mutex.ReleaseMutex() }
      } else {
        for ($i = 0; $i -lt 180 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 500 }
      }
      if ($Action -eq "open") { Start-Process $Url }
    }
  }
} catch {
  Show-Message "Video to Prompt couldn't start.`n`n$($_.Exception.Message)" 16
  exit 1
} finally {
  $mutex.Dispose()
}
