# Run only on a fresh Windows GitHub-hosted VM, after verifying and installing
# the public Desktop package. Upload the JSON output, not the profile or logs.
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Exe,
  [Parameter(Mandatory)] [string] $Version,
  [Parameter(Mandatory)] [ValidateSet('Arm64', 'X64')] [string] $Architecture,
  [Parameter(Mandatory)] [string] $Output,
  [switch] $SeedLibrary
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Run this disposable-profile baseline only on a fresh Windows GitHub-hosted runner.'
}
if ($env:RUNNER_ARCH -ine $Architecture) { throw "Expected runner architecture $Architecture." }
if (-not [Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0) {
  throw 'No interactive desktop. Do not interpret window measurements on this runner.'
}
$exePath = (Resolve-Path -LiteralPath $Exe).Path
$actual = [Diagnostics.FileVersionInfo]::GetVersionInfo($exePath).ProductVersion
# Windows can expose the version resource's trailing zero revision.
if ($actual -ne $Version -and $actual -ne "${Version}.0") {
  throw "Expected $Version executable; got $actual."
}
if (Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($exePath)) -ErrorAction SilentlyContinue) {
  throw 'Desktop is already running. Use a new job/VM.'
}

$profile = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'OpenReader'
if (Test-Path -LiteralPath $profile) { throw 'An OpenReader profile already exists. Use a new job/VM.' }
New-Item -ItemType Directory -Path $profile | Out-Null
# Disable background updates so a warm launch cannot silently change versions.
'{"automatic":false}' | Set-Content -Encoding ascii -LiteralPath (Join-Path $profile 'updates.json')
$logFile = Join-Path $profile 'logs/runtime.log'
$doc = Join-Path $env:RUNNER_TEMP 'openreader-startup-fixture.txt'
$db = Join-Path $profile 'docstore/sqlite3.db'
$timeline = [Collections.Generic.List[object]]::new()
$active = $null
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class OpenReaderStartupProbe {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr window);
  public static bool IsVisibleElectronWindow(IntPtr window) {
    if (window == IntPtr.Zero || !IsWindowVisible(window)) return false;
    var name = new StringBuilder(256);
    return GetClassName(window, name, name.Capacity) > 0
      && name.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal);
  }
}
'@

function Measure-Launch([string] $Name, [string] $ImportFile = '') {
  $offset = if (Test-Path -LiteralPath $logFile) { (Get-Item -LiteralPath $logFile).Length } else { 0 }
  $elapsed = [Diagnostics.Stopwatch]::StartNew()
  if ($ImportFile) {
    $script:active = Start-Process -PassThru -FilePath $exePath -ArgumentList ('"{0}"' -f $ImportFile)
  } else {
    $script:active = Start-Process -PassThru -FilePath $exePath
  }
  $timeline.Add([pscustomobject]@{ launch = $Name; stage = 'process-start'; ms = 0 })
  $rules = [ordered]@{
    'nats-ready-observed' = 'Embedded nats-server is ready at'
    'worker-spawn-observed' = 'Starting embedded compute-worker'
    'worker-listening-observed' = 'compute worker listening'
    'worker-ready-observed' = 'Embedded compute-worker is ready at'
    'web-server-ready-observed' = 'Ready in [0-9.]+[ms]+'
    'first-owner-created-observed' = 'auth.desktop_owner.created'
    'owner-session-failed-observed' = 'auth.desktop_session.failed'
    'worker-timeout-observed' = 'Embedded compute-worker did not become ready'
    'initial-broker-failure-observed' = 'Initial compute policy fetch failed'
    'policy-refresh-failure-observed' = 'compute policy refresh failed'
    'nats-consumer-warning-observed' = 'Missing consumer metafile'
    'electron-window-visible-observed' = ''
  }
  $seen = @{}
  while ($elapsed.Elapsed.TotalSeconds -lt 180) {
    $log = ''
    if (Test-Path -LiteralPath $logFile) {
      $stream = [IO.File]::Open($logFile, 'Open', 'Read', 'ReadWrite')
      try {
        if ($stream.Length -lt $offset) { throw 'Runtime log rotated; snapshot the log offsets per run instead.' }
        $stream.Position = $offset
        $reader = [IO.StreamReader]::new($stream)
        $log = $reader.ReadToEnd()
      } finally { $stream.Dispose() }
    }
    $active.Refresh()
    foreach ($rule in $rules.GetEnumerator()) {
      if ($seen.ContainsKey($rule.Key)) { continue }
      $matched = if ($rule.Key -eq 'electron-window-visible-observed') {
        -not $active.HasExited -and [OpenReaderStartupProbe]::IsVisibleElectronWindow($active.MainWindowHandle)
      } else { $log -match $rule.Value }
      if ($matched) {
        $seen[$rule.Key] = $true
        $timeline.Add([pscustomobject]@{ launch = $Name; stage = $rule.Key; ms = $elapsed.ElapsedMilliseconds })
      }
    }
    if ($active.HasExited) { throw "$Name exited before a usable window (code $($active.ExitCode))." }
    if ($seen['worker-timeout-observed']) { throw "$Name worker readiness timed out." }
    if ($seen['owner-session-failed-observed']) { throw "$Name owner sign-in failed." }
    if ($seen['web-server-ready-observed'] -and $seen['electron-window-visible-observed']) { return }
    Start-Sleep -Milliseconds 150
  }
  throw "$Name did not report both web readiness and a native window. Check runner interactivity and logs."
}

function Close-Probe {
  if ($active -and -not $active.HasExited) {
    if (-not $active.CloseMainWindow() -or -not $active.WaitForExit(25000)) {
      throw 'Desktop did not quit normally. Do not reuse this VM or profile for more samples.'
    }
  }
}

try {
  Measure-Launch 'clean-first'
  Close-Probe
  Measure-Launch 'clean-second'
  Close-Probe
  if ($SeedLibrary) {
    'Synthetic OpenReader startup test document.' | Set-Content -Encoding ascii -LiteralPath $doc
    Measure-Launch 'seed-import' $doc
    $wait = [Diagnostics.Stopwatch]::StartNew()
    $found = $false
    while (-not $found -and $wait.Elapsed.TotalSeconds -lt 30) {
      if (Test-Path -LiteralPath $db) {
        $found = (& node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1],{readOnly:true}); try { console.log(db.prepare('SELECT 1 FROM documents WHERE name=?').get('openreader-startup-fixture.txt') ? 'found' : 'not yet'); } finally { db.close(); }" $db) -eq 'found'
      }
      if (-not $found) { Start-Sleep -Milliseconds 500 }
    }
    if (-not $found) { throw 'The fixture did not appear in the disposable library.' }
    Close-Probe
    Measure-Launch 'seeded-first'
    Close-Probe
    Measure-Launch 'seeded-second'
    Close-Probe
  }
} finally {
  [pscustomobject]@{ version = $Version; architecture = $Architecture; timelines = $timeline.ToArray() } |
    ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 -LiteralPath $Output
}
