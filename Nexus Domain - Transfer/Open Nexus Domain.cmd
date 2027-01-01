@echo off
setlocal
cd /d "%~dp0"

rem ---------------------------------------------------------------
rem  OPTIONAL: if another program already uses port 8642 and you do
rem  not want Nexus Domain to shift to 8643, remove the "rem "
rem  below and pick your own number.
rem set NEXUS_DOMAIN_PORT=8642
rem ---------------------------------------------------------------

set "NODE="
if exist "node\node.exe" set "NODE=node\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE=node"
)
if not defined NODE (
  echo Nexus Domain cannot find Node.js on this computer.
  echo.
  echo It looked for this folder's own "node\node.exe", then the usual
  echo Windows install in Program Files, then Node.js on your PATH.
  echo.
  echo Fix it either by:
  echo   1. copying the complete Nexus Domain folder again from the
  echo      computer that has it, including the "node" sub-folder, or
  echo   2. installing Node.js from  https://nodejs.org  - take the LTS
  echo      Windows installer, double-click it, press Next through
  echo      everything - then open this file again.
  echo.
  echo Nothing else about Nexus Domain needs installing either way.
  pause
  exit /b 1
)

"%NODE%" server.mjs --open
if errorlevel 1 (
  echo.
  echo Nexus Domain stopped. Anything it printed above should say why.
  echo Your files are still in the "Rooms" folder inside this folder.
  pause
)
