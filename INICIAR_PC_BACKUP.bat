@echo off
title MU RACE COMMAND CENTER - PC BACKUP (FAILOVER AUTOMATICO)
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js no esta instalado en esta PC.
  echo Descargalo gratis en: https://nodejs.org/ (Version LTS)
  pause
  exit /b 1
)

echo ==============================================================
echo   MU THE MATRIX - NODO BACKUP (RELEVO AUTOMATICO 24/7)
echo ==============================================================
echo.
echo MODO FAILOVER INTELIGENTE:
echo - Mientras la PC Principal este encendida, este equipo queda en
echo   STANDBY sin duplicar mensajes ni alertas en Discord.
echo - Apenas se apague la PC Principal (~75s sin latido), este equipo
echo   toma el control automaticamente del Ranking y del Watchdog!
echo.
start "MTM - Auto-Sync Ranking (BACKUP)" cmd /k "cd /d "%~dp0" && node scripts/cloud-sync.js --watch --backup"
start "MTM - Party Watchdog 30s (BACKUP)" cmd /k "cd /d "%~dp0" && node scripts/party-watchdog.js --watch --backup"

echo [OK] Nodo de Respaldo activado correctamente.
timeout /t 5
