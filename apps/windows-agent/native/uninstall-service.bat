@echo off
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Please right-click uninstall-service.bat and choose "Run as administrator".
  pause
  exit /b 1
)
sc stop ZEZHAconnectHelper >nul 2>&1
sc delete ZEZHAconnectHelper >nul 2>&1
echo ZEZHAconnectHelper service removed.
pause
