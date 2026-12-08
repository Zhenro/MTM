@echo off
title ACTUALIZAR SCRIPTS DESDE GITHUB - MU RACE TRACKER
cd /d "%~dp0"

echo ==============================================================
echo   ACTUALIZANDO SCRIPTS DESDE GITHUB (SIN BORRAR TUS CUENTAS)
echo ==============================================================
echo.

powershell -NoProfile -Command "Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/scripts/party-watchdog.js' -OutFile 'scripts\party-watchdog.js'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/scripts/cloud-sync.js' -OutFile 'scripts\cloud-sync.js'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/scripts/razas-bot.js' -OutFile 'scripts\razas-bot.js'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/scripts/google-apps-script.gs' -OutFile 'scripts\google-apps-script.gs'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/Zhenro/MTM/main/INICIAR_PC_PRINCIPAL.bat' -OutFile 'INICIAR_PC_PRINCIPAL.bat'"

if errorlevel 1 (
  echo [ERROR] No se pudo descargar desde GitHub. Verifica tu conexion.
  pause
  exit /b 1
)

echo [OK] Scripts actualizados!
echo Ahora cierra las ventanas negras viejas y abre INICIAR_PC_PRINCIPAL.bat
pause
