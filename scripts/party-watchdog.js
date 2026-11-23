const fs = require('fs');
const path = require('path');
const os = require('os');

const SECRET_FILE = path.join(__dirname, '..', 'data', 'accounts.secret.json');
const STATE_FILE = path.join(__dirname, '..', 'data', 'watchdog-state.json');
const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || 'https://mtm-g18b.onrender.com';
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const IS_BACKUP_NODE = process.argv.includes('--backup') || process.env.NODE_ROLE === 'backup';
const NODE_ID = `${os.hostname()}-${IS_BACKUP_NODE ? 'backup' : 'primary'}`;
const DEFAULT_ALERTS_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DEFAULT_BOARD_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3NDIyMTc5NDk5NzQ0MDY1NS9UZy1rSllOVnl5OFRhMzI5OENRU2NEd042ajNuSGlVQnB6MTdvVWFkZ21UQUFHX2NmQ0MwRzJ2Y1ZIbElCR1g2YWtlTw==';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function loadAccountsConfig() {
  const defaultAlerts = Buffer.from(DEFAULT_ALERTS_WEBHOOK_B64, 'base64').toString('utf8');
  const defaultBoard = Buffer.from(DEFAULT_BOARD_WEBHOOK_B64, 'base64').toString('utf8');

  if (process.env.MTM_ACCOUNTS_JSON) {
    try {
      const parsed = JSON.parse(process.env.MTM_ACCOUNTS_JSON);
      return {
        alertsWebhookUrl: process.env.DISCORD_ALERTS_WEBHOOK || process.env.DISCORD_WEBHOOK_URL || defaultAlerts,
        liveBoardWebhookUrl: process.env.DISCORD_LIVE_BOARD_WEBHOOK || defaultBoard,
        pollIntervalSeconds: Number(process.env.WATCHDOG_INTERVAL_SECONDS) || 30,
        repeatOfflineAlertMinutes: Number(process.env.REPEAT_OFFLINE_ALERT_MINUTES) || 3,
        accounts: Array.isArray(parsed) ? parsed : (parsed.accounts || [])
      };
    } catch (e) {
      console.error('Error parsing MTM_ACCOUNTS_JSON:', e.message);
    }
  }
  if (fs.existsSync(SECRET_FILE)) {
    const fileCfg = JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8'));
    return {
      ...fileCfg,
      alertsWebhookUrl: fileCfg.alertsWebhookUrl || fileCfg.discordWebhookUrl || defaultAlerts,
      liveBoardWebhookUrl: fileCfg.liveBoardWebhookUrl || defaultBoard,
      pollIntervalSeconds: Number(process.env.WATCHDOG_INTERVAL_SECONDS) || fileCfg.pollIntervalSeconds || 30,
      repeatOfflineAlertMinutes: fileCfg.repeatOfflineAlertMinutes || 3
    };
  }
  return {
    alertsWebhookUrl: defaultAlerts,
    liveBoardWebhookUrl: defaultBoard,
    pollIntervalSeconds: 30,
    repeatOfflineAlertMinutes: 3,
    accounts: []
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { accounts: {}, liveMessageId: null, lastCheckAt: null };
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return { accounts: {}, liveMessageId: null, lastCheckAt: null };
  }
}

function saveState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
}

function stripTags(str) {
  return (str || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

// Strict boundary match: ensures "Status:" does NOT match "VIP Status:"
function extractUserCpField(html, labelText) {
  const escaped = labelText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`>\\s*${escaped}\\s*<\\/div>\\s*<div[^>]*>([\\s\\S]*?)<\\/div>`, 'i');
  const m = html.match(re);
  return m ? stripTags(m[1]) : '';
}

// Mu The Matrix server clock is Colombia Time (UTC-5)
const MTM_UTC_OFFSET_HOURS = -5;

function parseMtmDateMs(dateText) {
  // e.g., "22/11/2026, 12:29" in UTC-5
  const m = (dateText || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const utcMs = Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]) - MTM_UTC_OFFSET_HOURS, Number(m[5]), 0);
  return utcMs;
}

function parseVipExpiryHours(vipText) {
  const expMs = parseMtmDateMs(vipText);
  if (!expMs) return null;
  return Number(((expMs - Date.now()) / 3600000).toFixed(1));
}

function computeOfflevelRemaining(lastLoginText, serverName) {
  const loginMs = parseMtmDateMs(lastLoginText);
  if (!loginMs) return null;
  const isVipServer = /vip/i.test(serverName || '');
  const maxHours = isVipServer ? 16 : 12;
  const expiresAtMs = loginMs + (maxHours * 3600000);
  const remainingMs = expiresAtMs - Date.now();
  const remainingMinutes = Math.max(0, Math.floor(remainingMs / 60000));
  const hrs = Math.floor(remainingMinutes / 60);
  const mins = remainingMinutes % 60;
  return {
    maxHours,
    remainingMinutes,
    formatted: `${hrs}h ${String(mins).padStart(2, '0')}m`,
    isUrgent: remainingMinutes <= 120 // <= 2 hours -> red alert
  };
}

const sessionCookies = new Map();

async function loginAccount(acc) {
  const initRes = await fetch('https://webx.muthematrix.com/login', {
    headers: { 'User-Agent': UA }
  });
  const setCookies = initRes.headers.getSetCookie ? initRes.headers.getSetCookie() : [initRes.headers.get('set-cookie')].filter(Boolean);
  const initCookie = setCookies.map(c => c.split(';')[0]).join('; ');

  const form = new URLSearchParams();
  form.append('username', acc.username);
  form.append('password', acc.password);
  form.append('submit', 'Ingresar');

  const loginRes = await fetch('https://webx.muthematrix.com/login', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cookie': initCookie,
      'Origin': 'https://webx.muthematrix.com',
      'Referer': 'https://webx.muthematrix.com/login'
    },
    body: form.toString()
  });

  const postCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie')].filter(Boolean);
  const map = new Map();
  for (const c of [...setCookies, ...postCookies]) {
    if (!c) continue;
    const [k, v] = c.split(';')[0].split('=');
    if (k && v) map.set(k.trim(), v.trim());
  }
  const cookie = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  sessionCookies.set(acc.character, cookie);
  return cookie;
}

async function fetchUserCpStatus(acc) {
  let cookie = sessionCookies.get(acc.character);
  if (!cookie) {
    cookie = await loginAccount(acc);
  }

  let cpRes = await fetch('https://webx.muthematrix.com/usercp', {
    headers: { 'User-Agent': UA, 'Cookie': cookie }
  });
  let html = await cpRes.text();

  if (!html.includes('Log Out') || !html.includes('usercp_info_text')) {
    cookie = await loginAccount(acc);
    cpRes = await fetch('https://webx.muthematrix.com/usercp', {
      headers: { 'User-Agent': UA, 'Cookie': cookie }
    });
    html = await cpRes.text();
  }

  const loggedIn = html.includes('Log Out') && html.includes('usercp_info_text');
  if (!loggedIn) {
    return {
      character: acc.character,
      ok: false,
      online: null,
      statusText: 'Error Sesión',
      server: '-',
      vipText: '-',
      vipHoursLeft: null,
      checkedAt: new Date().toISOString()
    };
  }

  const statusText = extractUserCpField(html, 'Status:');
  const server = extractUserCpField(html, 'Servidor:') || '-';
  const lastLogin = extractUserCpField(html, 'Ultimo Ingreso:') || '-';
  const vipText = extractUserCpField(html, 'VIP Status:') || '-';

  // Strict validation: only mark Offline if explicitly "Offline" (avoid false positives on HTML changes)
  const lowerStatus = statusText.toLowerCase();
  if (lowerStatus !== 'online' && lowerStatus !== 'offline') {
    return {
      character: acc.character,
      ok: false,
      online: null,
      statusText: 'Parse Error',
      server: '-',
      vipText,
      vipHoursLeft: parseVipExpiryHours(vipText),
      checkedAt: new Date().toISOString()
    };
  }

  const online = lowerStatus === 'online';
  const vipHoursLeft = parseVipExpiryHours(vipText);
  const offlevel = online ? computeOfflevelRemaining(lastLogin, server) : null;

  return {
    character: acc.character,
    role: acc.role || 'Party',
    ok: true,
    online,
    statusText: online ? 'Online' : 'Offline',
    server: online ? server : 'Desconectado',
    lastLogin,
    offlevel,
    vipText,
    vipHoursLeft,
    checkedAt: new Date().toISOString()
  };
}

// Live-Updating Single Discord Status Board (PATCHes the same Discord message every 30s without spamming!)
async function upsertLiveDiscordBoard(webhookUrl, existingMessageId, results, intervalSec) {
  if (!webhookUrl) return existingMessageId;

  const onlineCount = results.filter(r => r.online === true).length;
  const totalCount = results.length;
  const allOnline = onlineCount === totalCount && totalCount > 0;
  const unixNow = Math.floor(Date.now() / 1000);

  // Render clean ANSI-colored table inside the live Discord board:
  // - Removes static server name (MTM-VIP4)
  // - Shows ONLINE + remaining /offlevel time in GREEN (>2h) or RED (<=2h)
  const ANSI_RESET = '\u001b[0m';
  const ANSI_GREEN = '\u001b[1;32m';
  const ANSI_RED = '\u001b[1;31m';
  const ANSI_YELLOW = '\u001b[1;33m';
  const ANSI_WHITE = '\u001b[1;37m';
  const ANSI_GRAY = '\u001b[0;37m';

  const tableLines = results.map(r => {
    const dot = r.online === true ? '🟢' : (r.online === false ? '🔴' : '🟡');
    const nameLabel = (r.role === 'Apoyo' ? `${r.character} (Apoyo)` : r.character).padEnd(16, ' ');

    if (r.online === true) {
      let timerPart = `${ANSI_GREEN}ONLINE${ANSI_RESET}`;
      if (r.offlevel) {
        const timerColor = r.offlevel.isUrgent ? ANSI_RED : ANSI_GREEN;
        const warnIcon = r.offlevel.isUrgent ? ' ⚠️' : '';
        timerPart = `${ANSI_GREEN}ONLINE${ANSI_RESET}  ${ANSI_GRAY}|${ANSI_RESET}  ${timerColor}⏳ ${r.offlevel.formatted}${warnIcon}${ANSI_RESET}`;
      }
      const vipPart = (r.vipHoursLeft !== null && r.vipHoursLeft <= 12)
        ? `  ${ANSI_YELLOW}(VIP ${r.vipHoursLeft}h)${ANSI_RESET}`
        : '';
      return `${dot} ${ANSI_WHITE}${nameLabel}${ANSI_RESET} ${timerPart}${vipPart}`;
    } else if (r.online === false) {
      return `${dot} ${ANSI_WHITE}${nameLabel}${ANSI_RESET} ${ANSI_RED}OFFLINE — ¡REVISAR!${ANSI_RESET}`;
    } else {
      return `${dot} ${ANSI_WHITE}${nameLabel}${ANSI_RESET} ${ANSI_YELLOW}Verificando...${ANSI_RESET}`;
    }
  });

  const boardBlock = '```ansi\n' + tableLines.join('\n') + '\n```';

  const anyUrgentOfflevel = results.some(r => r.online === true && r.offlevel && r.offlevel.isUrgent);

  const payload = {
    username: '📡 MU Party Monitor (En Vivo)',
    embeds: [
      {
        title: !allOnline
          ? `🔴 MONITOR EN VIVO — ALERTA DE DESCONEXIÓN (${onlineCount}/${totalCount} ONLINE)`
          : anyUrgentOfflevel
            ? `🟠 MONITOR EN VIVO — RENOVAR /OFFLEVEL PRONTO (${onlineCount}/${totalCount} ONLINE)`
            : `🟢 MONITOR EN VIVO — PARTY COMPLETA (${onlineCount}/${totalCount} ONLINE)`,
        color: !allOnline ? 0xef4444 : (anyUrgentOfflevel ? 0xf59e0b : 0x10b981),
        description: boardBlock + `⏱️ Último chequeo: <t:${unixNow}:R> • 🟢 >2h / 🔴 ≤2h para renovar \`/offlevel\``,
        footer: {
          text: 'Panel en Tiempo Real (16h VIP / 12h Normal • Se actualiza solo cada 30s)'
        },
        timestamp: new Date().toISOString()
      }
    ]
  };

  // Try editing (PATCH) existing live board message first
  if (existingMessageId) {
    try {
      const patchUrl = `${webhookUrl}/messages/${existingMessageId}`;
      const res = await fetch(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        return existingMessageId;
      }
    } catch (e) {}
  }

  // Otherwise create a new live board message with ?wait=true so Discord returns its message ID
  try {
    const postUrl = `${webhookUrl}?wait=true`;
    const res = await fetch(postUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      const data = await res.json();
      console.log(`📌 Created Live Discord Status Board (Message ID: ${data.id})`);
      return data.id;
    }
  } catch (e) {
    console.error('Error posting Live Discord Board:', e.message);
  }
  return existingMessageId;
}

async function sendUrgentDiscordAlert(webhookUrl, embed, mentionEveryone = true) {
  if (!webhookUrl) return;
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: '🚨 ALERTA PARTY DC',
        content: mentionEveryone ? '@here 🚨 **¡ATENCIÓN PARTY! SE DETECTÓ UNA DESCONEXIÓN**' : '🚨 **¡ATENCIÓN PARTY! RECORDATORIO DE DESCONEXIÓN**',
        embeds: [embed]
      })
    });
    console.log(`Urgent DC alert sent to alerts channel (status ${res.status}): ${embed.title}`);
  } catch (e) {
    console.error('Error sending urgent alert:', e.message);
  }
}

async function fetchRemoteLiveStatus() {
  if (!REMOTE_SYNC_URL) return null;
  try {
    const res = await fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/live-status`);
    if (res.ok) return await res.json();
  } catch (e) {}
  return null;
}

async function pushLiveStatusToRender(statuses, liveMessageId) {
  if (!REMOTE_SYNC_URL) return;
  try {
    const res = await fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/live-status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Pin': ADMIN_PIN
      },
      body: JSON.stringify({
        adminPin: ADMIN_PIN,
        nodeId: NODE_ID,
        liveMessageId,
        checkedAt: new Date().toISOString(),
        statuses
      })
    });
    if (!res.ok) {
      console.warn('Render live-status response:', res.status);
    }
  } catch (e) {}
}

let isChecking = false;

async function runCheckCycle() {
  if (isChecking) return;
  isChecking = true;

  try {
    const cfg = loadAccountsConfig();
    if (!cfg.accounts || cfg.accounts.length === 0) return;

    const prevState = loadState();
    const intervalSec = Math.max(20, cfg.pollIntervalSeconds || 30);

    // FAILOVER LEADER CHECK: Check Render's /api/live-status to share liveMessageId and avoid running simultaneously when Primary is alive
    const remoteLive = await fetchRemoteLiveStatus();
    if (remoteLive && remoteLive.liveMessageId && !prevState.liveMessageId) {
      prevState.liveMessageId = remoteLive.liveMessageId;
    }

    if (IS_BACKUP_NODE && remoteLive && remoteLive.checkedAt && remoteLive.nodeId && remoteLive.nodeId !== NODE_ID) {
      const ageSec = (Date.now() - new Date(remoteLive.checkedAt).getTime()) / 1000;
      if (ageSec < 75) {
        const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        console.log(`[${timeStr}] 💤 Standby (Backup): PC Principal (${remoteLive.nodeId}) activa hace ${Math.round(ageSec)}s. Esperando...`);
        return;
      }
      console.log(`⚡ FAILOVER ACTIVADO: PC Principal inactiva hace ${Math.round(ageSec)}s. Tomando control desde Backup (${NODE_ID})!`);
    }

    // Query all 5 accounts concurrently (using persistent PHPSESSID cookies — super fast, <1s total!)
    const results = await Promise.all(
      cfg.accounts.map(async (acc, idx) => {
        // Stagger by 150ms to be polite to the server
        await new Promise(r => setTimeout(r, idx * 150));
        try {
          return await fetchUserCpStatus(acc);
        } catch (err) {
          return {
            character: acc.character,
            ok: false,
            online: null,
            statusText: 'Error Red',
            server: '-',
            vipText: '-',
            vipHoursLeft: null,
            checkedAt: new Date().toISOString()
          };
        }
      })
    );

    const dcAlerts = [];
    const stillOfflineReminders = [];
    const reconnectNotices = [];
    const vipWarnings = [];
    const offlevelWarnings = [];
    const nowMs = Date.now();
    const repeatIntervalMs = Math.max(1, cfg.repeatOfflineAlertMinutes || 3) * 60 * 1000;

    for (const st of results) {
      const prev = prevState.accounts ? prevState.accounts[st.character] : null;
      if (!st.ok) continue;

      if (prev && prev.online === true && st.online === false) {
        st.offlineSinceMs = nowMs;
        st.lastOfflineAlertMs = nowMs;
        dcAlerts.push(`🔴 **${st.character}** SE DESCONECTÓ! (Estaba en \`${prev.server}\`)`);
      } else if (prev && prev.online === false && st.online === false) {
        st.offlineSinceMs = prev.offlineSinceMs || nowMs;
        st.lastOfflineAlertMs = prev.lastOfflineAlertMs || nowMs;
        if (nowMs - st.lastOfflineAlertMs >= repeatIntervalMs) {
          const minsDown = Math.max(1, Math.round((nowMs - st.offlineSinceMs) / 60000));
          stillOfflineReminders.push(`🔴 **${st.character}** sigue **OFFLINE** (lleva ~${minsDown} min desconectado)`);
          st.lastOfflineAlertMs = nowMs;
        }
      } else if (!prev && st.online === false) {
        st.offlineSinceMs = nowMs;
        st.lastOfflineAlertMs = nowMs;
        dcAlerts.push(`🔴 **${st.character}** está **OFFLINE** en este momento!`);
      } else if (prev && prev.online === false && st.online === true) {
        const minsDown = prev.offlineSinceMs ? Math.max(1, Math.round((nowMs - prev.offlineSinceMs) / 60000)) : null;
        const downNote = minsDown ? ` *(estuvo offline ~${minsDown} min)*` : '';
        reconnectNotices.push(`🟢 **${st.character}** volvió a conectarse en **\`${st.server}\`**${downNote}`);
      }

      // Proactive /offlevel alert once when <= 60 minutes left (reset when lastLogin changes)
      const sameSession = prev && prev.lastLogin === st.lastLogin;
      if (st.online && st.offlevel && st.offlevel.remainingMinutes <= 60 && !(sameSession && prev.offlevelWarned)) {
        offlevelWarnings.push(`⏰ **${st.character}**: le queda **${st.offlevel.formatted}** de \`/offlevel\` (Último ingreso: \`${st.lastLogin}\`). ¡Renovar pronto!`);
        st.offlevelWarned = true;
      } else if (sameSession && prev.offlevelWarned) {
        st.offlevelWarned = true;
      }

      if (st.vipHoursLeft !== null && st.vipHoursLeft > 0 && st.vipHoursLeft <= 3.0 && (!prev || !prev.vipWarned)) {
        vipWarnings.push(`⏳ **${st.character}**: VIP por vencer en **${st.vipHoursLeft}h** (\`${st.vipText}\`)`);
        st.vipWarned = true;
      } else if (prev && prev.vipWarned && st.vipHoursLeft !== null && st.vipHoursLeft <= 3.0) {
        st.vipWarned = true;
      }
    }

    // 1. Update Live-Editing Status Board ONLY in the dedicated Status Channel (liveBoardWebhookUrl)
    const liveMessageId = await upsertLiveDiscordBoard(
      cfg.liveBoardWebhookUrl,
      prevState.liveMessageId,
      results,
      intervalSec
    );

    // 2. Send immediate PING alert to the Main Chat Channel (#1800 -> alertsWebhookUrl) when someone disconnects
    if (dcAlerts.length > 0) {
      await sendUrgentDiscordAlert(cfg.alertsWebhookUrl, {
        title: '🔴 DESCONEXIÓN DETECTADA EN TIEMPO REAL',
        color: 0xef4444,
        description: dcAlerts.join('\n'),
        footer: { text: 'MU Party Watchdog • Chequeo cada 30s' },
        timestamp: new Date().toISOString()
      }, true);
    }

    // 3. Send reminder every 3 min if someone is STILL offline
    if (stillOfflineReminders.length > 0 && dcAlerts.length === 0) {
      await sendUrgentDiscordAlert(cfg.alertsWebhookUrl, {
        title: '⚠️ RECORDATORIO — PJ SIGUE DESCONECTADO',
        color: 0xf97316,
        description: stillOfflineReminders.join('\n'),
        footer: { text: 'MU Party Watchdog • Recordatorio automático cada 3 min' },
        timestamp: new Date().toISOString()
      }, false);
    }

    // 4. Send reconnect notice to #1800
    if (reconnectNotices.length > 0) {
      await fetch(cfg.alertsWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: '✅ MU Party Watchdog',
          embeds: [{
            title: '🟢 Reconexión Confirmada',
            color: 0x10b981,
            description: reconnectNotices.join('\n'),
            timestamp: new Date().toISOString()
          }]
        })
      }).catch(() => {});
    }

    // 5. Send /offlevel renewal alert (< 1 hour left) to #1800
    if (offlevelWarnings.length > 0) {
      await fetch(cfg.alertsWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: '⏰ MU Offlevel Monitor',
          content: '@here ⏰ **RENOVAR `/offlevel` PRONTO**',
          embeds: [{
            title: '⏰ Tiempo de /offlevel por agotarse (≤ 1 hora)',
            color: 0xf97316,
            description: offlevelWarnings.join('\n'),
            timestamp: new Date().toISOString()
          }]
        })
      }).catch(() => {});
    }

    // 6. Send VIP expiry warning to #1800
    if (vipWarnings.length > 0) {
      await fetch(cfg.alertsWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: '⏳ MU Party Watchdog',
          embeds: [{
            title: '⏳ Aviso de Vencimiento de VIP',
            color: 0xf59e0b,
            description: vipWarnings.join('\n'),
            timestamp: new Date().toISOString()
          }]
        })
      }).catch(() => {});
    }

    // Save state
    const newState = {
      lastCheckAt: new Date().toISOString(),
      liveMessageId,
      accounts: {}
    };
    for (const r of results) {
      const prev = prevState.accounts ? prevState.accounts[r.character] : null;
      newState.accounts[r.character] = r.ok ? r : (prev || r);
    }
    saveState(newState);

    // Sync sanitized status to Render Web Dashboard
    const sanitized = results.map(r => ({
      character: r.character,
      online: r.online,
      statusText: r.statusText,
      server: r.server,
      vipText: r.vipText,
      vipHoursLeft: r.vipHoursLeft,
      checkedAt: r.checkedAt
    }));
    await pushLiveStatusToRender(sanitized, liveMessageId);

    const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    console.log(`[${timeStr}] Live Check (${results.filter(r => r.online).length}/${results.length} Online): ${results.map(r => `${r.character}:${r.statusText}(${r.server})`).join(' | ')}`);
  } finally {
    isChecking = false;
  }
}

const isWatchMode = process.argv.includes('--watch');
if (isWatchMode) {
  const cfg = loadAccountsConfig();
  const intervalMs = Math.max(20, cfg.pollIntervalSeconds || 30) * 1000;
  console.log(`📡 MU Live Party Monitor started (updating every ${intervalMs / 1000}s)...`);
  runCheckCycle().catch(console.error);
  setInterval(() => {
    runCheckCycle().catch(console.error);
  }, intervalMs);
} else {
  runCheckCycle().catch(err => {
    console.error('Watchdog error:', err);
    process.exit(0);
  });
}
