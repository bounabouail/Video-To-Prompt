@echo off
rem Opens Video to Prompt: starts the background server if needed (no window), then opens the browser.
rem The desktop shortcut does the same through launch-hidden.vbs. To stop it: scripts\server.ps1 stop
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0server.ps1" open
