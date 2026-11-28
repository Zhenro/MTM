@echo off
title MU RACE COMMAND CENTER - PC PRINCIPAL 100% AUTONOMA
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

echo ====================================================================
echo   MU THE MATRIX - NODO AUTONOMO 24/7 - SIN DEPENDENCIA DE RENDER
echo ====================================================================
echo.
start "MTM - Auto-Sync Ranking + Radar PvP" cmd /k "cd /d "%~dp0" && "%NODE_BIN%" scripts/cloud-sync.js --watch"
start "MTM - Party Watchdog Anti-WAF" cmd /k "cd /d "%~dp0" && "%NODE_BIN%" scripts/party-watchdog.js --watch"
start "MTM - Bot Interactivo /razas" cmd /k "cd /d "%~dp0" && "%NODE_BIN%" scripts/razas-bot.js"

echo [OK] Los 3 servicios autonomos fueron iniciados correctamente.
timeout /t 4 >nul
