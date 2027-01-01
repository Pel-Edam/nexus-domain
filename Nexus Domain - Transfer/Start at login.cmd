@echo off
setlocal
cd /d "%~dp0"

rem Puts a shortcut in this user's Startup folder so Nexus Domain starts
rem itself when this person signs in, with the window minimized. Nothing is
rem installed and no administrator rights are needed - it is only a
rem shortcut (it points at Keep it running.cmd, so a crash heals itself).
rem Stop starting.cmd removes it again.

powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = (New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup') + '\Nexus Domain.lnk'); $s.TargetPath = '%~dp0Keep it running.cmd'; $s.WorkingDirectory = '%~dp0'; $s.WindowStyle = 7; $s.Save()"
if errorlevel 1 (
  echo.
  echo  The shortcut could not be made. Nothing was changed.
  echo.
  pause
  exit /b 1
)
echo.
echo  Done. From now on, Nexus Domain starts by itself when you sign in to
echo  this computer, with the black window opened minimized, kept running
echo  by Keep it running.cmd. The window
echo  still has to stay open while people are using it.
echo.
echo  To undo this, double-click Stop starting.cmd.
echo.
pause
exit /b 0
