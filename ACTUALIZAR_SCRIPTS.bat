@echo off
title ACTUALIZAR SCRIPTS DESDE GITHUB - MU RACE TRACKER
cd /d "%~dp0"

echo ==============================================================
echo   ACTUALIZANDO SCRIPTS DESDE GITHUB (SIN BORRAR TUS CUENTAS)
echo ==============================================================
echo.

powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/scripts/party-watchdog.js' -OutFile 'scripts\party-watchdog.js'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/scripts/cloud-sync.js' -OutFile 'scripts\cloud-sync.js'"

if errorlevel 1 (
  echo [ERROR] No se pudo descargar desde GitHub. Verifica tu conexion o si el repo es privado.
  pause
  exit /b 1
)

echo [OK] Scripts actualizados!
echo Ahora cierra las 2 ventanas negras viejas y vuelve a abrir INICIAR_PC_PRINCIPAL.bat
pause
