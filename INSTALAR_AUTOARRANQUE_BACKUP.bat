@echo off
title INSTALAR AUTO-ARRANQUE EN WINDOWS - MU RACE TRACKER
cd /d "%~dp0"

echo ==============================================================
echo   INSTALADOR DE AUTO-ARRANQUE CON WINDOWS (MODO BACKUP)
echo ==============================================================
echo.
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "TARGET_BAT=%~dp0INICIAR_PC_BACKUP.bat"
set "VBS_PATH=%STARTUP_DIR%\MTM_Race_Backup.vbs"

echo Set WshShell = CreateObject("WScript.Shell") > "%VBS_PATH%"
echo WshShell.CurrentDirectory = "%~dp0" >> "%VBS_PATH%"
echo WshShell.Run "cmd /c node scripts/cloud-sync.js --watch --backup", 0, False >> "%VBS_PATH%"
echo WshShell.Run "cmd /c node scripts/party-watchdog.js --watch --backup", 0, False >> "%VBS_PATH%"

echo [OK] Auto-arranque silencioso instalado en:
echo %VBS_PATH%
echo.
echo Cada vez que se encienda esta PC de respaldo, los dos bots
echo arrancaran solos en segundo plano (sin ventanas visibles).
pause
