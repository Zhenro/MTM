# ⚔️ MU The Matrix — Race Command Center (Lvl 1800)

Dashboard táctico en tiempo real y sistema de alertas por **Webhook de Discord** diseñado para monitorear la carrera a **Nivel 1800 (`Nivel Normal + Nivel Master + % Master Exp`)** en **Mu The Matrix**.

## 🚀 Características Principales (v2.0)

- **Ranking Unificado de las 16 Razas (800 Jugadores):** La web oficial de Mu The Matrix ordena su Top 50 general por *Grand Resets*, ocultando a jugadores en la punta de la carrera que tienen `0 GR`. Este motor consulta las 16 categorías de clase y calcula la posición real por `Nivel Total + (% Master Exp / 100)`.
- **Smart Polling Anti-Rate-Limit (16x menos tráfico):** Verifica cada 2 minutos una única ruta ligera buscando cambios en `Ultima Actualizacion @ ...` y solo descarga las 16 razas cuando el servidor del juego publica un nuevo corte.
- **Actualización Instantánea por SSE (`Server-Sent Events`):** Empuja el nuevo corte a todos los navegadores abiertos sin recargar la página.
- **Alarma Sonora en Navegador (`🔊 ON/OFF`):** Emite una alerta acústica si algún integrante de tu Party gana `0.00%` de experiencia entre dos cortes (posible desconexión o muerte).
- **Integración Completa con Discord Webhook:**
  - Reportes automáticos en cada corte de la web.
  - Alertas de estancamiento (`0.00% EXP`) y alertas de sobrepaso (`🚨 Overtake`).
- **Listo para producción en Render:**
  - Endpoint `/api/health` para monitoreo con *UptimeRobot* / *cron-job.org*.
  - Protección por PIN (`ADMIN_PIN`, por defecto `1800`) y ocultación total del token del Webhook en el frontend.

## 🛠️ Despliegue en Render.com

1. En Render, crea un nuevo **Web Service** conectado a `https://github.com/Zhenro/MTM` (o usa **Blueprint** con `render.yaml`).
2. Configura las variables de entorno en Render (`Environment`):
   - `DISCORD_WEBHOOK_URL`: Tu URL del Webhook de Discord.
   - `ADMIN_PIN`: `1800` (o el PIN que prefieras para tu party).
   - `PARTY_MEMBERS`: `aikoMe,AlcheFirex,LegnarDL,RuneLayz,Lockwood`
3. *(Opcional para evitar que Render Free se duerma a los 15 min)*: Registra `https://<tu-app>.onrender.com/api/health` en [cron-job.org](https://cron-job.org) o [UptimeRobot](https://uptimerobot.com) cada 5 minutos.
