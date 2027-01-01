@echo off
rem Rebuild the Windows program and refresh the updates website in one step.
rem The Linux/macOS program must be built separately on Linux or macOS with:
rem   sh build-exe.sh
rem then copied into the sibling "Nexus Domain\Updates Site\exe\NexusDomain-linux".

setlocal
cd /d "%~dp0"

rem The updates site lives in the sibling "Nexus Domain" folder.
for %%I in ("%~dp0..\Nexus Domain") do set "APPDIR=%%~fI"
set "SITE=%APPDIR%\Updates Site"

echo [1/3] Building Windows program...
call node build-exe.mjs
if errorlevel 1 goto fail

echo [2/3] Copying program into the site...
if not exist "%SITE%\exe" mkdir "%SITE%\exe"
copy /Y "sea-build\NexusDomain.exe" "%SITE%\exe\NexusDomain.exe" >nul
if errorlevel 1 goto fail

echo [3/3] Refreshing the website...
node "%SITE%\dev\build.mjs" "%APPDIR%"
if errorlevel 1 goto fail

echo.
echo Done. Run "netlify deploy --prod --dir %SITE%\dist" to publish.
goto end
:fail
echo Build failed.
exit /b 1
:end
endlocal