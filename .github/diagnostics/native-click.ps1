param([int]$X,[int]$Y)
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Native {
 [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
[Native]::SetProcessDPIAware() | Out-Null
$p = Get-Process 'OpenReader Desktop' | Where-Object {$_.MainWindowHandle -ne 0} | Select-Object -First 1
if (!$p) { throw 'OpenReader has no visible window' }
$h = [IntPtr]$p.MainWindowHandle
[Native]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 250
if ([Native]::GetForegroundWindow() -ne $h) { throw 'OpenReader is not the foreground window' }
$pt = New-Object Native+POINT
$pt.X = $X
$pt.Y = $Y
if (![Native]::ClientToScreen($h,[ref]$pt)) { throw 'ClientToScreen failed' }
if (![Native]::SetCursorPos($pt.X,$pt.Y)) { throw 'SetCursorPos failed' }
Start-Sleep -Milliseconds 120
[Native]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 60
[Native]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
Write-Output "OS click: client $X,$Y screen $($pt.X),$($pt.Y)"
