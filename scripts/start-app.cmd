@echo off
rem Starts Video to Prompt (if it isn't already running) and opens it in your browser.
rem The server runs in a minimized window titled "Video to Prompt server" - close that window to stop it.
title Video to Prompt
cd /d "%~dp0.."

rem Already running? Just open the browser.
curl -s -o nul -m 3 http://localhost:3000/ && goto open

echo Starting Video to Prompt...
start "Video to Prompt server - close this window to stop" /min cmd /k "corepack pnpm dev"

rem Wait for the server (first start compiles the page, ~15s).
set /a tries=0
:wait
timeout /t 2 /nobreak >nul
curl -s -o nul -m 60 http://localhost:3000/ && goto open
set /a tries+=1
if %tries% lss 45 goto wait
echo.
echo The server didn't start. Open the "Video to Prompt server" window in the taskbar to see why.
pause
exit /b 1

:open
start "" http://localhost:3000/
exit /b 0
