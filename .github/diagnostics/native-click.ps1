param([int]$X=0,[int]$Y=0,[int]$Width=0,[int]$Height=0,[switch]$Probe)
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
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int cx,int cy,uint flags);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h,uint msg,IntPtr wp,IntPtr lp);
 [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
}
'@
[Native]::SetProcessDPIAware() | Out-Null
$p = Get-Process 'OpenReader Desktop' | Where-Object {$_.MainWindowHandle -ne 0} | Select-Object -First 1
if (!$p) { throw 'OpenReader has no visible window' }
$h = [IntPtr]$p.MainWindowHandle
if ($Width -gt 0) { if (![Native]::SetWindowPos($h,[IntPtr]::Zero,0,0,$Width,$Height,0x14)) {throw "Resize failed"}; exit 0 }
[Native]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 250
if ([Native]::GetForegroundWindow() -ne $h) { throw 'OpenReader is not the foreground window' }
$pt = New-Object Native+POINT
$pt.X = $X
$pt.Y = $Y
if (![Native]::ClientToScreen($h,[ref]$pt)) { throw 'ClientToScreen failed' }
if (![Native]::SetCursorPos($pt.X,$pt.Y)) { throw 'SetCursorPos failed' }
Start-Sleep -Milliseconds 120
$lparam = [IntPtr](($pt.Y -band 0xffff) * 65536 + ($pt.X -band 0xffff))
$hit = [Native]::SendMessage($h,0x84,[IntPtr]::Zero,$lparam)
Write-Output "WM_NCHITTEST: $hit, WindowFromPoint: $([Native]::WindowFromPoint($pt))"
if($Probe){exit 0}
[Native]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 60
[Native]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
Write-Output "OS click: client $X,$Y screen $($pt.X),$($pt.Y)"
