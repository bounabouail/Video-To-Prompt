' Runs scripts\server.ps1 without any window (used by the desktop / startup shortcuts).
' Usage: wscript.exe launch-hidden.vbs [open|start|stop|restart]
Option Explicit
Dim shell, folder, action
Set shell = CreateObject("WScript.Shell")
folder = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
action = "open"
If WScript.Arguments.Count > 0 Then action = WScript.Arguments(0)
shell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & folder & "\server.ps1"" " & action, 0, False
