@echo off
REM Run this script as Administrator on Laptop 1 to enable Ctrl+Alt+Del (SendSAS).
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Please right-click install-service.bat and choose "Run as administrator".
  pause
  exit /b 1
)

set "EXE=%~dp0zezh-service.exe"
if not exist "%EXE%" (
  echo Missing zezh-service.exe next to this script.
  pause
  exit /b 1
)

reg add "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System" /v SoftwareSASGeneration /t REG_DWORD /d 3 /f
sc stop ZEZHAconnectHelper >nul 2>&1
sc delete ZEZHAconnectHelper >nul 2>&1
sc create ZEZHAconnectHelper binPath= "\"%EXE%\"" start= auto DisplayName= "ZEZHAconnect Elevated Helper"
sc start ZEZHAconnectHelper
echo.
echo Done! ZEZHAconnectHelper service installed for Ctrl+Alt+Del support.
pause
