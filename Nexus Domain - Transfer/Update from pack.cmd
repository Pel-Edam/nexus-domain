@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

rem When the program starts this script, it passes the zip path as %1 and
rem sets AUTO=1 so there are no questions and no pauses.
set "AUTO="
if not "%~1"=="" (
  set "AUTO=1"
  set "ZIP=%~1"
)

rem Apply an update pack without dragging files by hand.
rem Drag the downloaded zip onto this window, press Enter. It checks the
rem download against Updates\manifest.txt when that list exists, waits for
rem the black window to close, unpacks over this folder and says the new
rem version. A pack carries program files only - rooms, names and history
rem stay exactly where they are.

set "PORT=%NEXUS_DOMAIN_PORT%"
if "%PORT%"=="" set "PORT=8642"

echo.
echo  NEXUS DOMAIN - apply an update pack
echo  -----------------------------------
echo  Your rooms and names stay exactly where they are: a pack carries
echo  the program files only.
echo.
echo  Drag the downloaded zip onto this window (nexus-domain-update-....zip
echo  or nexus-domain-full-....zip), then press Enter.
echo.
if not defined AUTO (
  set "ZIP="
  set /p "ZIP=  Zip file: "
)
if not defined ZIP goto :cancelled
set "ZIP=%ZIP:"=%"
if not exist "%ZIP%" (
  echo.
  echo  That file does not exist - check the name and try again.
  if not defined AUTO pause
  exit /b 1
)
if exist "%ZIP%\" (
  echo.
  echo  That is a folder, not the pack. Drag the .zip file itself.
  if not defined AUTO pause
  exit /b 1
)
for %%F in ("%ZIP%") do set "NAME=%%~nxF"
echo.!NAME!| findstr /I /B /L /C:"nexus-domain-" >nul
if errorlevel 1 (
  echo.
  echo  "!NAME!" does not look like a Nexus Domain pack - those are named
  echo  nexus-domain-update-...zip or nexus-domain-full-...zip.
  if not defined AUTO pause
  exit /b 1
)
echo.!NAME!| findstr /I /E /L /C:".zip" >nul
if errorlevel 1 (
  echo.
  echo  That is not a .zip file. Use the pack you downloaded.
  if not defined AUTO pause
  exit /b 1
)

rem If this folder keeps a hash list, offer to check the download against it.
if exist "Updates\manifest.txt" (
  set "WANT="
  for /f "tokens=2" %%H in ('findstr /I /C:"!NAME!" "Updates\manifest.txt" 2^>nul') do if not defined WANT set "WANT=%%H"
  if defined WANT (
    set "GOT="
    for /f "skip=1 tokens=* delims=" %%H in ('certutil -hashfile "%ZIP%" SHA256 2^>nul') do if not defined GOT set "GOT=%%H"
    if defined GOT if /I not "!GOT!"=="!WANT!" (
      echo.
      echo  WARNING: this zip does not match the hash recorded in
      echo  Updates\manifest.txt. It may be a damaged download, or a file
      echo  that is not the pack it claims to be.
      if defined AUTO goto :cancelled
      set "GO="
      set /p "GO=  Type YES to continue anyway: "
      if /I not "!GO!"=="YES" goto :cancelled
    )
  )
)

rem The program must not be running while its files are replaced.
where curl >nul 2>&1
if not errorlevel 1 goto :autowait
if defined AUTO (
  timeout /t 5 /nobreak >nul
  goto :unpack
)
echo.
echo  Close the black window now, then press Enter when it is closed.
pause >nul
goto :unpack

:autowait
set /a WAITED=0
:wait
curl -s -m 2 -o nul "http://127.0.0.1:%PORT%/" 2>nul
if errorlevel 1 goto :closed
echo  Nexus Domain is still running. Close its black window and wait here -
echo  checking again every 5 seconds. (Press Ctrl+C to cancel.)
timeout /t 5 /nobreak >nul
set /a WAITED+=5
if !WAITED! lss 180 goto :wait
echo  Still running after 3 minutes. Nothing was changed.
if not defined AUTO pause
exit /b 1

:closed
echo  The black window is closed. Unpacking...

:unpack
echo.
echo  Unpacking over this folder...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '.' -Force"
if errorlevel 1 (
  echo.
  echo  That zip could not be unpacked - it may be an incomplete download.
  echo  Download it again and repeat this. If the program starts, it is fine;
  echo  if it does not, the download was the problem.
  if not defined AUTO pause
  exit /b 1
)
if not exist "version.txt" (
  echo.
  echo  Something is wrong - version.txt is missing after unpacking.
  if not defined AUTO pause
  exit /b 1
)
set "NEWVER="
set /p NEWVER=<version.txt
echo.
echo  Done. This folder is now version !NEWVER!.
echo  Double-click Open Nexus Domain.cmd to start it again.
echo  Your rooms, names and history were not touched.
echo.
if defined AUTO exit /b 0
pause
exit /b 0

:cancelled
echo.
echo  Nothing was changed.
echo.
if defined AUTO exit /b 1
pause
exit /b 1
