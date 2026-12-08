# 🔁 Guía Rápida: Despliegue en PC de Respaldo (Backup con Failover Automático)

Este paquete portátil permite correr los bots en una **PC prestada / de respaldo** sin instalar dependencias (`npm install` NO es necesario: es 100% Node.js nativo sin librerías externas).

## 📋 Requisitos en la PC de Backup (Solo 1)
1. Tener instalado **Node.js (v18 o superior)** — si no lo tiene, se descarga en 1 minuto desde https://nodejs.org/ (botón **LTS**).

## 🚀 Pasos de Instalación (30 segundos)
1. Copia la carpeta completa **`MTM-Backup-Portable`** (o el archivo `.zip` descomprimido) en cualquier ruta de la PC de respaldo (por ejemplo `C:\MTM-Backup\`).
2. **Para encenderlo al instante y ver las consolas en vivo:**
   - Haz doble clic en **`INICIAR_PC_BACKUP.bat`**.
3. ***(Opcional)*** **Para que arranque solo y oculto cada vez que se prenda esa PC:**
   - Haz doble clic en **`INSTALAR_AUTOARRANQUE_BACKUP.bat`**.

## ⚡ ¿Cómo funciona el Relevo Automático (Failover)?
- **Cuando tu PC Principal está encendida:**
  - La PC de Backup entra automáticamente en modo **`💤 Standby`** (no duplica mensajes de Discord ni toca el tablero fijo).
- **Cuando apagas tu PC Principal:**
  - A los **~75 segundos** sin recibir latido de tu PC Principal en Render (`/api/live-status`), la PC de Backup imprime **`⚡ FAILOVER ACTIVADO`**, toma automáticamente el **mismo mensaje fijo del Monitor En Vivo** de Discord (sin crear uno nuevo) y asume tanto las alertas de desconexión cada 30s como los reportes horarios de EXP/Top 20.
- **Cuando vuelves a prender tu PC Principal:**
  - La PC Principal retoma el control y la PC de Backup vuelve suavemente a **`💤 Standby`**.
