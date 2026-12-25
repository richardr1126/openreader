param(
  [Parameter(Mandatory=$true)][int]$ProcessId,
  [int]$X=0, [int]$Y=0,
  [int]$Width=0, [int]$Height=0,
  [switch]$Drag
)

$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class NativeWindow {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
}
'@

[NativeWindow]::SetProcessDPIAware() | Out-Null
$window = (Get-Process -Id $ProcessId).MainWindowHandle
if ($window -eq [IntPtr]::Zero) { throw 'OpenReader has no visible window' }
if ($Width -gt 0) {
  if (![NativeWindow]::SetWindowPos($window, [IntPtr]::Zero, 20, 20, $Width, $Height, 0x14)) { throw 'Resize failed' }
  exit 0
}

[NativeWindow]::SetForegroundWindow($window) | Out-Null
Start-Sleep -Milliseconds 250
if ([NativeWindow]::GetForegroundWindow() -ne $window) { throw 'OpenReader is not foreground' }
$point = New-Object NativeWindow+POINT
$point.X = $X
$point.Y = $Y
if (![NativeWindow]::ClientToScreen($window, [ref]$point)) { throw 'ClientToScreen failed' }
if (![NativeWindow]::SetCursorPos($point.X, $point.Y)) { throw 'SetCursorPos failed' }
Start-Sleep -Milliseconds 120
$lparam = [IntPtr](($point.Y -band 0xffff) * 65536 + ($point.X -band 0xffff))
$hit = [NativeWindow]::SendMessage($window, 0x84, [IntPtr]::Zero, $lparam).ToInt64()
$expected = if ($Drag) { 2 } else { 1 } # HTCAPTION or HTCLIENT
if ($hit -ne $expected) { throw "WM_NCHITTEST at $X,$Y returned $hit, expected $expected" }

$before = New-Object NativeWindow+RECT
$after = New-Object NativeWindow+RECT
if (![NativeWindow]::GetWindowRect($window, [ref]$before)) { throw 'GetWindowRect failed' }
[NativeWindow]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
try {
  Start-Sleep -Milliseconds 100
  if ($Drag) {
    foreach ($step in 1..8) {
      if (![NativeWindow]::SetCursorPos(($point.X + 4 * $step), ($point.Y + 3 * $step))) { throw 'Drag movement failed' }
      Start-Sleep -Milliseconds 40
    }
  }
} finally {
  [NativeWindow]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
}
if ($Drag) {
  Start-Sleep -Milliseconds 200
  if (![NativeWindow]::GetWindowRect($window, [ref]$after)) { throw 'GetWindowRect after drag failed' }
  if (($after.Left - $before.Left) -lt 20 -or ($after.Top - $before.Top) -lt 15) { throw 'Dragging did not move the window' }
}
Write-Output "Native input passed at $X,$Y (WM_NCHITTEST $hit)"
