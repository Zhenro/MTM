@echo off
title MU RACE COMMAND CENTER - PC PRINCIPAL (24/7)
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js no esta instalado en esta PC.
  echo Descargalo gratis en: https://nodejs.org/ (Version LTS)
  pause
  exit /b 1
)

echo ==============================================================
echo   MU THE MATRIX - NODO PRINCIPAL (RANKING + WATCHDOG 30s)
echo ==============================================================
echo.
echo Iniciando Sincronizador de Cortes (Top 100 + Bols + Discord)...
start "MTM - Auto-Sync Ranking (Principal)" cmd /k "cd /d "%~dp0" && node scripts/cloud-sync.js --watch"

echo Iniciando Watchdog de Desconexiones (6 Cuentas cada 30s)...
start "MTM - Party Watchdog 30s (Principal)" cmd /k "cd /d "%~dp0" && node scripts/party-watchdog.js --watch"

echo.
echo [OK] Ambos servicios estan corriendo en ventanas separadas.
echo Puedes minimizar las ventanas negras y seguir jugando tranquilo.
timeout /t 5
