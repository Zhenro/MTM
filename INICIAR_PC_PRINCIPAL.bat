@echo off
title MU RACE COMMAND CENTER - PC PRINCIPAL
cd /d "%~dp0"

set "NODE_BIN=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "NODE_BIN=C:\Program Files\nodejs\node.exe"
  ) else (
    echo [ERROR] Node.js no esta instalado en esta PC.
    echo Descargalo gratis en https://nodejs.org/
    pause
    exit /b 1
  )
)

echo ==============================================================
echo   MU THE MATRIX - NODO PRINCIPAL - RANKING + WATCHDOG 30s
echo ==============================================================
echo.
start "MTM - Auto-Sync Ranking" cmd /k "cd /d "%~dp0" && "%NODE_BIN%" scripts/cloud-sync.js --watch"
start "MTM - Party Watchdog 30s" cmd /k "cd /d "%~dp0" && "%NODE_BIN%" scripts/party-watchdog.js --watch"

echo [OK] Ambos servicios iniciados correctamente.
timeout /t 4 >nul
