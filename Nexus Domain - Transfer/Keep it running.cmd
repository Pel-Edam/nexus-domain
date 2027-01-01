@echo off
setlocal
cd /d "%~dp0"

rem Find Node.js the same way Open Nexus Domain.cmd does.
set "NODE="
if exist "node\node.exe" set "NODE=node\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE=node"
)
if not defined NODE (
  echo Nexus Domain cannot find Node.js on this computer.
  echo Install it from  https://nodejs.org  - take the LTS Windows
  echo installer - then open this file again.
  pause
  exit /b 1
)

echo Nexus Domain runs from this window and starts itself again if it
echo ever stops on its own. Close this window to stop sharing for good.
echo.

:start
"%NODE%" server.mjs
echo.
echo Nexus Domain stopped at %time%. Starting again in 5 seconds...
echo Press Ctrl+C during the countdown to stay stopped.
timeout /t 5 >nul
if errorlevel 1 goto :done
goto :start

:done
echo.
echo Stopped. Your files stay in the Domains folder.
pause
