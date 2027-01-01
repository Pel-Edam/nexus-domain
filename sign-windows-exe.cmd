@echo off
setlocal
cd /d "%~dp0"
if "%NEXUS_CERT_FILE%"=="" (
  echo Set NEXUS_CERT_FILE to your .pfx path, and NEXUS_CERT_PASSWORD if needed.
  exit /b 1
)

rem Find signtool.exe.
set "SIGNTOOL="
where signtool >nul 2>&1
if not errorlevel 1 set "SIGNTOOL=signtool"

if not defined SIGNTOOL (
  for %%P in (
    "C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe"
    "C:\Program Files (x86)\Windows Kits\10\App Certification Kit\signtool.exe"
  ) do if exist %%P set "SIGNTOOL=%%~P"
)

if not defined SIGNTOOL (
  echo signtool.exe not found. Install the Windows SDK or add it to PATH.
  exit /b 1
)

rem Clear the stale certificate-table entry left by the node base binary.
python -c "import struct,sys; p=sys.argv[1]; d=bytearray(open(p,'rb').read()); o=struct.unpack_from('<I',d,0x3C)[0]; e=o+4+20+112+4*8; struct.pack_into('<II',d,e,0,0); open(p,'wb').write(d)" "sea-build\NexusDomain.exe"
if errorlevel 1 (
  echo Failed to patch the exe.
  exit /b 1
)

"%SIGNTOOL%" sign /f "%NEXUS_CERT_FILE%" /p "%NEXUS_CERT_PASSWORD%" /tr http://timestamp.digicert.com /td sha256 /fd sha256 "sea-build\NexusDomain.exe"
if errorlevel 1 pause