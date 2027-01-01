@echo off
setlocal
cd /d "%~dp0"

rem Plain-English health check: is Nexus Domain answering on this computer,
rem is something else on the port, or is nothing running at all.

set "PORT=%NEXUS_DOMAIN_PORT%"
if "%PORT%"=="" set "PORT=8642"
set "CODE="
where curl >nul 2>&1
if not errorlevel 1 (
  for /f %%C in ('curl -s -m 3 -o "%TEMP%\nexus-check.html" -w "%%{http_code}" "http://127.0.0.1:%PORT%/" 2^>nul') do set "CODE=%%C"
) else (
  for /f %%C in ('powershell -NoProfile -Command "if ((Test-NetConnection -ComputerName 127.0.0.1 -Port %PORT% -WarningAction SilentlyContinue).TcpTestSucceeded) { 200 } else { 000 }"') do set "CODE=%%C"
)
if "%CODE%"=="200" (
  findstr /C:"Nexus Domain" "%TEMP%\nexus-check.html" >nul 2>&1
  if not errorlevel 1 (
    echo.
    echo  RUNNING. Nexus Domain is up on this computer at
    echo      http://127.0.0.1:%PORT%
    echo  Other computers use the address printed in its black window.
    echo.
    del "%TEMP%\nexus-check.html" 2>nul
    pause
    exit /b 0
  )
  echo.
  echo  Something ELSE is answering on port %PORT% - that is not Nexus Domain.
  echo  If its black window is open, read the address it shows: the program
  echo  moves to the next port when this one is already taken.
  echo.
  del "%TEMP%\nexus-check.html" 2>nul
  pause
  exit /b 1
)
echo.
echo  NOT RUNNING on this computer - nothing answered on port %PORT%.
echo  Double-click Open Nexus Domain.cmd to start it.
echo  If its black window IS open, read the address it shows instead;
echo  the program may have moved to another port.
echo.
pause
exit /b 1
