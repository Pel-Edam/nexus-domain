@echo off
setlocal
cd /d "%~dp0"

rem Writes a clean, program-only copy into the folder beside this one
rem ("..\Nexus Domain - Transfer"). Domains, Logs, Backups and keys stay here.
rem You can pass a different target folder as the first argument.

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

"%NODE%" make-transfer.mjs %*
if errorlevel 1 (
  echo.
  echo Nothing was copied over private data. Check the message above.
  echo.
  pause
  exit /b 1
)
echo.
pause
