@echo off
setlocal
cd /d "%~dp0"
node build-exe.mjs
if errorlevel 1 pause