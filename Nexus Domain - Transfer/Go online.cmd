@echo off
setlocal
cd /d "%~dp0"

rem Online mode: the black window plus a free Cloudflare tunnel, each in its
rem own window. This is the deliberate way to put Nexus Domain on the internet
rem - six-digit codes, https, and only until you close both windows.

set "TUNNEL=cloudflared"
if exist "cloudflared.exe" set "TUNNEL=%~dp0cloudflared.exe"
where cloudflared >nul 2>nul
if errorlevel 1 if not exist "cloudflared.exe" (
  echo Online mode needs the free Cloudflare tool "cloudflared".
  echo.
  echo Download the Windows amd64 zip from
  echo   https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/installation/
  echo unzip it, and save cloudflared.exe either in this folder or somewhere
  echo on your PATH. Then run this file again.
  echo.
  pause
  exit /b 1
)

set "NODE="
if exist "node\node.exe" set "NODE=node\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE=node"
)
if not defined NODE (
  echo Nexus Domain cannot find Node.js on this computer.
  echo Install it from  https://nodejs.org  - take the LTS Windows installer.
  pause
  exit /b 1
)

echo Close any other Nexus Domain windows first - online mode wants the
echo usual port to itself. Starting both halves now...
echo.
start "Nexus Domain - online" cmd /k ""%NODE%" server.mjs --trusted-proxy=127.0.0.1 --code-digits=6"
timeout /t 2 >nul
start "Nexus tunnel" cmd /k ""%TUNNEL%" tunnel --url http://127.0.0.1:8642"
echo.
echo  Watch the "Nexus tunnel" window: the first time it starts it prints
echo  an https:// address (something.trycloudflare.com). That link works
echo  anywhere - give it to people with the six-digit code from the black
echo  window. Both windows must stay open; close them to go back to normal.
echo.
pause
