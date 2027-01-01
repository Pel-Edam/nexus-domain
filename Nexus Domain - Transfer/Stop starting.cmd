@echo off
setlocal
cd /d "%~dp0"

rem Removes the shortcut "Start at login.cmd" made. It only ever touches
rem that one shortcut - nothing else is installed, so nothing else is
rem removed either.

set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Nexus Domain.lnk"
if exist "%LNK%" (
  del /q "%LNK%"
  echo.
  echo  Done. Nexus Domain will no longer start by itself at sign-in.
  echo  You can bring it back with Start at login.cmd.
  echo.
  pause
  exit /b 0
)
echo.
echo  This computer does not start Nexus Domain by itself - nothing to remove.
echo.
pause
exit /b 0
