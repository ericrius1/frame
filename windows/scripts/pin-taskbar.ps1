# Pins Frame to the Windows taskbar.
# Windows offers apps no API for this, so the script does what a person would: it
# right-clicks Frame's taskbar button and picks "Pin to taskbar" from the jump list,
# found through UI Automation. It waits until the keyboard and mouse have been idle
# for a few seconds, then puts the pointer and the focused window back.
param(
    [string]$Exe = (Join-Path $env:LOCALAPPDATA 'Programs\Frame\Frame.exe'),
    [string]$AppId = 'dev.frame.capture',
    [int]$IdleSeconds = 6,
    [int]$WaitMinutes = 30
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FramePin {
    [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    public static uint IdleMilliseconds() {
        var info = new LASTINPUTINFO();
        info.cbSize = (uint)Marshal.SizeOf(info);
        GetLastInputInfo(ref info);
        return unchecked((uint)Environment.TickCount - info.dwTime);
    }
    public static void RightClick(int x, int y) {
        SetCursorPos(x, y);
        mouse_event(0x0008, 0, 0, 0, UIntPtr.Zero);
        mouse_event(0x0010, 0, 0, 0, UIntPtr.Zero);
    }
    public static void LeftClick(int x, int y) {
        SetCursorPos(x, y);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }
    public static void Escape() {
        keybd_event(0x1B, 0, 0, UIntPtr.Zero);
        keybd_event(0x1B, 0, 2, UIntPtr.Zero);
    }
}
'@
[FramePin]::SetProcessDPIAware() | Out-Null
$AE = [Windows.Automation.AutomationElement]

function Test-Pinned {
    $dir = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
    if (-not (Test-Path -LiteralPath $dir)) { return $false }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($link in Get-ChildItem -LiteralPath $dir -Filter *.lnk) {
        $target = $shell.CreateShortcut($link.FullName).TargetPath
        if ($target -and ($target -ieq $Exe)) { return $true }
    }
    return $false
}

function Find-TaskbarButton {
    $condition = New-Object Windows.Automation.PropertyCondition($AE::ClassNameProperty, 'Shell_TrayWnd')
    $tray = $AE::RootElement.FindFirst([Windows.Automation.TreeScope]::Children, $condition)
    if (-not $tray) { return $null }
    $buttons = $tray.FindAll([Windows.Automation.TreeScope]::Descendants,
        (New-Object Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [Windows.Automation.ControlType]::Button)))
    foreach ($button in $buttons) {
        $id = $button.Current.AutomationId
        $name = $button.Current.Name
        if ($id -eq "Appid: $AppId" -or $name -match '^Frame( - |$)') { return $button }
    }
    return $null
}

# The jump list opens as a CoreWindow ("Jump List for Frame") that takes focus, and it
# is not reachable from the root's children, so start from the focused element and walk
# up to it. Its items carry stable automation ids: TaskbarPin and TaskbarUnpin.
function Find-JumpList {
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    $element = $AE::FocusedElement
    for ($i = 0; $i -lt 8 -and $element; $i++) {
        if ($element.Current.ClassName -eq 'Windows.UI.Core.CoreWindow') { return $element }
        $element = $walker.GetParent($element)
    }
    return $null
}

function Find-MenuItem {
    $deadline = (Get-Date).AddSeconds(4)
    while ((Get-Date) -lt $deadline) {
        try {
            $list = Find-JumpList
            if ($list) {
                foreach ($id in @('TaskbarPin', 'TaskbarUnpin')) {
                    $item = $list.FindFirst([Windows.Automation.TreeScope]::Descendants,
                        (New-Object Windows.Automation.PropertyCondition($AE::AutomationIdProperty, $id)))
                    if ($item) { return $item }
                }
            }
        } catch { }
        Start-Sleep -Milliseconds 150
    }
    return $null
}

if (Test-Pinned) { Write-Host 'Frame is already pinned to the taskbar.'; exit 0 }
if (-not (Test-Path -LiteralPath $Exe)) { throw "Frame is not installed at $Exe" }

# Frame needs a taskbar button: launching it again shows its window.
$button = Find-TaskbarButton
if (-not $button) {
    Start-Process -FilePath $Exe
    for ($i = 0; $i -lt 40 -and -not $button; $i++) { Start-Sleep -Milliseconds 250; $button = Find-TaskbarButton }
}
if (-not $button) { throw 'Could not find Frame on the taskbar.' }

$deadline = (Get-Date).AddMinutes($WaitMinutes)
while ([FramePin]::IdleMilliseconds() -lt $IdleSeconds * 1000) {
    if ((Get-Date) -gt $deadline) { throw 'Gave up waiting for an idle moment to pin Frame.' }
    Start-Sleep -Milliseconds 500
}

$pointer = New-Object FramePin+POINT
[FramePin]::GetCursorPos([ref]$pointer) | Out-Null
$foreground = [FramePin]::GetForegroundWindow()
try {
    $button = Find-TaskbarButton
    $rect = $button.Current.BoundingRectangle
    [FramePin]::RightClick([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2))
    $item = Find-MenuItem
    if (-not $item) { [FramePin]::Escape(); throw 'The taskbar menu did not offer "Pin to taskbar".' }
    if ($item.Current.AutomationId -eq 'TaskbarUnpin') {
        [FramePin]::Escape()
    } else {
        $pattern = $null
        if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            $pattern.Invoke()
        } else {
            $r = $item.Current.BoundingRectangle
            [FramePin]::LeftClick([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
        }
    }
} finally {
    [FramePin]::SetCursorPos($pointer.X, $pointer.Y) | Out-Null
    if ($foreground -ne [IntPtr]::Zero) { [FramePin]::SetForegroundWindow($foreground) | Out-Null }
}

for ($i = 0; $i -lt 20; $i++) {
    if (Test-Pinned) { Write-Host 'Pinned Frame to the taskbar.'; exit 0 }
    Start-Sleep -Milliseconds 250
}
throw 'Pin did not take effect.'
