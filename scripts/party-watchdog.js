const fs = require('fs');
const path = require('path');
const os = require('os');

const SECRET_FILE = path.join(__dirname, '..', 'data', 'accounts.secret.json');
const DISCORD_SECRET_FILE = path.join(__dirname, '..', 'data', 'discord.secret.json');
const STATE_FILE = path.join(__dirname, '..', 'data', 'watchdog-state.json');
const SESSIONS_FILE = path.join(__dirname, '..', 'data', 'sessions.secret.json');
const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || ''; // Empty = 100% Autonomous (No Render dependency)
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const IS_BACKUP_NODE = process.argv.includes('--backup') || process.env.NODE_ROLE === 'backup';
const NODE_ID = `${os.hostname()}-${IS_BACKUP_NODE ? 'backup' : 'primary'}`;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MTM_UTC_OFFSET_HOURS = -5; // Mu The Matrix server clock (Colombia UTC-5)

// Safe Staggered Timing (5 to 8 minutes per full cycle across 6 accounts):
// Each account is checked individually with a 50-80 second random pause between accounts (~6.5 min full cycle).
// Zero bursts, persistent cookies on disk, automatic 20-min circuit breaker on 403/429.
const STAGGER_MIN_MS = 50 * 1000; // 50s min gap between accounts (6 * 50s = 5 min full cycle)
const STAGGER_MAX_MS = 80 * 1000; // 80s max gap between accounts (6 * 80s = 8 min full cycle)
const WAF_COOLDOWN_MS = 20 * 60 * 1000; // 20-minute automatic pause if WAF challenges

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function randomBetween(minMs, maxMs) {
  return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

function loadDiscordSecretWebhooks() {
  if (!fs.existsSync(DISCORD_SECRET_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(DISCORD_SECRET_FILE, 'utf8')) || {};
  } catch (e) {
    return {};
  }
}

function loadAccountsConfig() {
  const ds = loadDiscordSecretWebhooks();
  const envAlerts = process.env.DISCORD_ALERTS_WEBHOOK || process.env.DISCORD_WEBHOOK_URL || '';
  const envBoard = process.env.DISCORD_LIVE_BOARD_WEBHOOK || '';

  if (process.env.MTM_ACCOUNTS_JSON) {
    try {
      const parsed = JSON.parse(process.env.MTM_ACCOUNTS_JSON);
      return {
        alertsWebhookUrl: envAlerts || ds.alertsWebhookUrl || ds.discordWebhookUrl || '',
        liveBoardWebhookUrl: envBoard || ds.liveBoardWebhookUrl || '',
        repeatOfflineAlertMinutes: Number(process.env.REPEAT_OFFLINE_ALERT_MINUTES) || 6,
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
      // Prefer data/discord.secret.json first so rotating webhooks in one place updates everything
      alertsWebhookUrl: envAlerts || ds.alertsWebhookUrl || ds.discordWebhookUrl || fileCfg.alertsWebhookUrl || fileCfg.discordWebhookUrl || '',
      liveBoardWebhookUrl: envBoard || ds.liveBoardWebhookUrl || fileCfg.liveBoardWebhookUrl || '',
      repeatOfflineAlertMinutes: fileCfg.repeatOfflineAlertMinutes || 6
    };
  }
  return {
    alertsWebhookUrl: envAlerts || ds.alertsWebhookUrl || '',
    liveBoardWebhookUrl: envBoard || ds.liveBoardWebhookUrl || '',
    repeatOfflineAlertMinutes: 6,
    accounts: []
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { accounts: {}, liveMessageId: null, lastCheckAt: null, wafPausedUntil: 0 };
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return { accounts: {}, liveMessageId: null, lastCheckAt: null, wafPausedUntil: 0 };
  }
}

function saveState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
}

function loadSavedSessions() {
  if (!fs.existsSync(SESSIONS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

function saveSavedSessions(sessionsObj) {
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessionsObj, null, 2));
  } catch (e) {}
}

function stripTags(str) {
  return (str || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function extractUserCpField(html, labelText) {
  const escaped = labelText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`>\\s*${escaped}\\s*<\\/div>\\s*<div[^>]*>([\\s\\S]*?)<\\/div>`, 'i');
  const m = html.match(re);
  return m ? stripTags(m[1]) : '';
}

function parseMtmDateMs(dateText) {
  const m = (dateText || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]) - MTM_UTC_OFFSET_HOURS, Number(m[5]), 0);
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

function isWafBlocked(res, html) {
  if (res && (res.status === 403 || res.status === 429 || res.status === 503)) return true;
  if (typeof html === 'string' && (html.includes('Just a moment...') || html.includes('Attention Required! | Cloudflare'))) {
    return true;
  }
  return false;
}

const savedSessions = loadSavedSessions();

async function loginAccount(acc) {
  const initRes = await fetchWithTimeout('https://webx.muthematrix.com/login', {
    headers: { 'User-Agent': UA }
  }, 15000);
  const initHtml = await initRes.text();
  if (isWafBlocked(initRes, initHtml)) {
    const err = new Error(`WAF_BLOCKED_LOGIN (${initRes.status})`);
    err.wafBlocked = true;
    throw err;
  }

  const setCookies = initRes.headers.getSetCookie ? initRes.headers.getSetCookie() : [initRes.headers.get('set-cookie')].filter(Boolean);
  const initCookie = setCookies.map(c => c.split(';')[0]).join('; ');

  // Human-like delay before form submit
  await sleep(randomBetween(1500, 3000));

  const form = new URLSearchParams();
  form.append('username', acc.username);
  form.append('password', acc.password);
  form.append('submit', 'Ingresar');

  const loginRes = await fetchWithTimeout('https://webx.muthematrix.com/login', {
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
  }, 15000);

  if (loginRes.status === 403 || loginRes.status === 429) {
    const err = new Error(`WAF_BLOCKED_POST (${loginRes.status})`);
    err.wafBlocked = true;
    throw err;
  }

  const postCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie')].filter(Boolean);
  const map = new Map();
  for (const c of [...setCookies, ...postCookies]) {
    if (!c) continue;
    const [k, v] = c.split(';')[0].split('=');
    if (k && v) map.set(k.trim(), v.trim());
  }
  const cookie = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  savedSessions[acc.character] = cookie;
  saveSavedSessions(savedSessions);
  return cookie;
}

async function fetchUserCpStatus(acc) {
  let cookie = savedSessions[acc.character];
  if (!cookie) {
    cookie = await loginAccount(acc);
  }

  let cpRes = await fetchWithTimeout('https://webx.muthematrix.com/usercp', {
    headers: { 'User-Agent': UA, 'Cookie': cookie }
  }, 15000);
  let html = await cpRes.text();
  if (isWafBlocked(cpRes, html)) {
    const err = new Error(`WAF_BLOCKED_USERCP (${cpRes.status})`);
    err.wafBlocked = true;
    throw err;
  }

  // Re-login ONLY if the saved session cookie expired
  if (!html.includes('Log Out') || !html.includes('usercp_info_text')) {
    await sleep(randomBetween(2000, 4000));
    cookie = await loginAccount(acc);
    cpRes = await fetchWithTimeout('https://webx.muthematrix.com/usercp', {
      headers: { 'User-Agent': UA, 'Cookie': cookie }
    }, 15000);
    html = await cpRes.text();
    if (isWafBlocked(cpRes, html)) {
      const err = new Error(`WAF_BLOCKED_USERCP_RETRY (${cpRes.status})`);
      err.wafBlocked = true;
      throw err;
    }
  }

  if (!html.includes('Log Out') || !html.includes('usercp_info_text')) {
    return {
      character: acc.character,
      role: acc.role || 'Party',
      ok: false,
      online: null,
      statusText: 'Error Sesión',
      server: '-',
      lastLogin: '-',
      vipText: '-',
      vipHoursLeft: null,
      checkedAt: new Date().toISOString()
    };
  }

  const statusText = extractUserCpField(html, 'Status:');
  const server = extractUserCpField(html, 'Servidor:') || '-';
  const lastLogin = extractUserCpField(html, 'Ultimo Ingreso:') || '-';
  const vipText = extractUserCpField(html, 'VIP Status:') || '-';

  const lowerStatus = statusText.toLowerCase();
  if (lowerStatus !== 'online' && lowerStatus !== 'offline') {
    return {
      character: acc.character,
      role: acc.role || 'Party',
      ok: false,
      online: null,
      statusText: 'Parse Error',
      server: '-',
      lastLogin,
      vipText,
      vipHoursLeft: parseVipExpiryHours(vipText),
      checkedAt: new Date().toISOString()
    };
  }

  const online = lowerStatus === 'online';
  return {
    character: acc.character,
    role: acc.role || 'Party',
    ok: true,
    online,
    statusText: online ? 'Online' : 'Offline',
    server: online ? server : 'Desconectado',
    lastLogin,
    vipText,
    vipHoursLeft: parseVipExpiryHours(vipText),
    checkedAt: new Date().toISOString()
  };
}

// --- DISCORD LIVE BOARD (PATCHES SAME MESSAGE WITHOUT SPAM) ---
async function upsertLiveDiscordBoard(webhookUrl, existingMessageId, orderedResults) {
  if (!webhookUrl) return existingMessageId;

  const onlineCount = orderedResults.filter(r => r.online === true).length;
  const totalCount = orderedResults.length;
  const allOnline = onlineCount === totalCount && totalCount > 0;
  const unixNow = Math.floor(Date.now() / 1000);

  const ANSI_RESET = '\u001b[0m';
  const ANSI_GREEN = '\u001b[1;32m';
  const ANSI_RED = '\u001b[1;31m';
  const ANSI_YELLOW = '\u001b[1;33m';
  const ANSI_WHITE = '\u001b[1;37m';
  const ANSI_GRAY = '\u001b[0;37m';

  const tableLines = orderedResults.map(r => {
    const dot = r.online === true ? '🟢' : (r.online === false ? '🔴' : '🟡');
    const nameLabel = (r.role === 'Apoyo' ? `${r.character} (Apoyo)` : r.character).padEnd(16, ' ');

    if (r.online === true) {
      const offlevel = computeOfflevelRemaining(r.lastLogin, r.server);
      let timerPart = `${ANSI_GREEN}ONLINE${ANSI_RESET}`;
      if (offlevel) {
        const timerColor = offlevel.isUrgent ? ANSI_RED : ANSI_GREEN;
        const warnIcon = offlevel.isUrgent ? ' ⚠️' : '';
        timerPart = `${ANSI_GREEN}ONLINE${ANSI_RESET}  ${ANSI_GRAY}|${ANSI_RESET}  ${timerColor}⏳ ${offlevel.formatted}${warnIcon}${ANSI_RESET}`;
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

  const anyUrgentOfflevel = orderedResults.some(r => {
    if (r.online !== true) return false;
    const off = computeOfflevelRemaining(r.lastLogin, r.server);
    return off && off.isUrgent;
  });

  const title = !allOnline
    ? `🔴 MONITOR EN VIVO — ALERTA DE DESCONEXIÓN (${onlineCount}/${totalCount} ONLINE)`
    : anyUrgentOfflevel
      ? `🟠 MONITOR EN VIVO — RENOVAR /OFFLEVEL PRONTO (${onlineCount}/${totalCount} ONLINE)`
      : `🟢 MONITOR EN VIVO — PARTY COMPLETA (${onlineCount}/${totalCount} ONLINE)`;

  const color = !allOnline ? 0xef4444 : (anyUrgentOfflevel ? 0xf59e0b : 0x10b981);

  const payload = {
    username: '📡 MU Party Monitor (En Vivo)',
    embeds: [
      {
        title,
        color,
        description: boardBlock + `⏱️ Último chequeo: <t:${unixNow}:R> • 🟢 >2h / 🔴 ≤2h para renovar \`/offlevel\``,
        footer: {
          text: 'Modo Escalonado Seguro (1 cuenta cada ~60s • Ciclo completo 5–8 min • 16h VIP / 12h Normal)'
        },
        timestamp: new Date().toISOString()
      }
    ]
  };

  if (existingMessageId) {
    try {
      const res = await fetchWithTimeout(`${webhookUrl}/messages/${existingMessageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }, 15000);
      if (res.ok) return existingMessageId;
    } catch (e) {}
  }

  try {
    const res = await fetchWithTimeout(`${webhookUrl}?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, 15000);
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

async function sendAlertMessage(webhookUrl, username, content, embed) {
  if (!webhookUrl) return;
  try {
    const body = { username, embeds: [embed] };
    if (content) body.content = content;
    await fetchWithTimeout(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, 15000);
  } catch (e) {
    console.error('Error sending Discord alert:', e.message);
  }
}

// --- ROUND-ROBIN SINGLE ACCOUNT CHECK (ZERO BURSTS, 1 ACCOUNT EVERY 50-80s = 5-8 MIN FULL CYCLE) ---
let currentAccountIndex = 0;

async function checkNextAccountStep() {
  const cfg = loadAccountsConfig();
  if (!cfg.accounts || cfg.accounts.length === 0) return;

  const state = loadState();
  const nowMs = Date.now();

  // Circuit Breaker check
  if (state.wafPausedUntil && nowMs < state.wafPausedUntil) {
    const minsLeft = Math.ceil((state.wafPausedUntil - nowMs) / 60000);
    console.log(`🛑 [Circuit Breaker WAF] En pausa de seguridad (${minsLeft} min restantes).`);
    return;
  }

  const acc = cfg.accounts[currentAccountIndex % cfg.accounts.length];
  currentAccountIndex = (currentAccountIndex + 1) % cfg.accounts.length;

  const prev = state.accounts ? state.accounts[acc.character] : null;
  const repeatIntervalMs = Math.max(2, cfg.repeatOfflineAlertMinutes || 6) * 60 * 1000;

  let st;
  try {
    st = await fetchUserCpStatus(acc);
  } catch (err) {
    if (err.wafBlocked) {
      console.warn(`⚠️ WAF detectado (${err.message}) revisando ${acc.character}. Activando pausa de 20 min.`);
      state.wafPausedUntil = nowMs + WAF_COOLDOWN_MS;
      saveState(state);
      return;
    }
    console.warn(`Error de red revisando ${acc.character}:`, err.message);
    return;
  }

  if (!st.ok) {
    console.warn(`⚠️ No se pudo leer estado válido para ${acc.character} (${st.statusText}); conservando estado anterior.`);
    return;
  }

  // Evaluate transitions for this single account immediately (no waiting for the other 5!)
  if (st.online === false) {
    if (prev && prev.online === true) {
      st.offlineSinceMs = nowMs;
      st.lastOfflineAlertMs = nowMs;
      await sendAlertMessage(cfg.alertsWebhookUrl, '🚨 ALERTA PARTY DC', '@here 🚨 **¡ATENCIÓN PARTY! SE DETECTÓ UNA DESCONEXIÓN**', {
        title: '🔴 DESCONEXIÓN DETECTADA EN TIEMPO REAL',
        color: 0xef4444,
        description: `🔴 **${st.character}** SE DESCONECTÓ! (Estaba en \`${prev.server}\`)`,
        footer: { text: 'MU Party Watchdog • Modo Escalonado Seguro' },
        timestamp: new Date().toISOString()
      });
    } else if (prev && prev.online === false) {
      st.offlineSinceMs = prev.offlineSinceMs || nowMs;
      st.lastOfflineAlertMs = prev.lastOfflineAlertMs || nowMs;
      if (nowMs - st.lastOfflineAlertMs >= repeatIntervalMs) {
        const minsDown = Math.max(1, Math.round((nowMs - st.offlineSinceMs) / 60000));
        st.lastOfflineAlertMs = nowMs;
        await sendAlertMessage(cfg.alertsWebhookUrl, '🚨 ALERTA PARTY DC', '🚨 **RECORDATORIO: PJ SIGUE DESCONECTADO**', {
          title: '⚠️ RECORDATORIO — PJ SIGUE OFFLINE',
          color: 0xf97316,
          description: `🔴 **${st.character}** sigue **OFFLINE** (lleva ~${minsDown} min desconectado)`,
          timestamp: new Date().toISOString()
        });
      }
    } else if (!prev) {
      st.offlineSinceMs = nowMs;
      st.lastOfflineAlertMs = nowMs;
      await sendAlertMessage(cfg.alertsWebhookUrl, '🚨 ALERTA PARTY DC', '@here 🚨 **¡ATENCIÓN PARTY! PJ DESCONECTADO**', {
        title: '🔴 PERSONAJE OFFLINE',
        color: 0xef4444,
        description: `🔴 **${st.character}** está **OFFLINE** en este momento!`,
        timestamp: new Date().toISOString()
      });
    }
  } else if (st.online === true) {
    if (prev && prev.online === false) {
      const minsDown = prev.offlineSinceMs ? Math.max(1, Math.round((nowMs - prev.offlineSinceMs) / 60000)) : null;
      const downNote = minsDown ? ` *(estuvo offline ~${minsDown} min)*` : '';
      await sendAlertMessage(cfg.alertsWebhookUrl, '✅ MU Party Watchdog', null, {
        title: '🟢 Reconexión Confirmada',
        color: 0x10b981,
        description: `🟢 **${st.character}** volvió a conectarse en **\`${st.server}\`**${downNote}`,
        timestamp: new Date().toISOString()
      });
    }

    // /offlevel <= 60 min alert
    const offlevel = computeOfflevelRemaining(st.lastLogin, st.server);
    const sameSession = prev && prev.lastLogin === st.lastLogin;
    if (offlevel && offlevel.remainingMinutes <= 60 && !(sameSession && prev.offlevelWarned)) {
      st.offlevelWarned = true;
      await sendAlertMessage(cfg.alertsWebhookUrl, '⏰ MU Offlevel Monitor', '@here ⏰ **RENOVAR `/offlevel` PRONTO**', {
        title: '⏰ Tiempo de /offlevel por agotarse (≤ 1 hora)',
        color: 0xf97316,
        description: `⏰ **${st.character}**: le queda **${offlevel.formatted}** de \`/offlevel\` (Último ingreso: \`${st.lastLogin}\`). ¡Renovar pronto!`,
        timestamp: new Date().toISOString()
      });
    } else if (sameSession && prev.offlevelWarned) {
      st.offlevelWarned = true;
    }

    // VIP expiry <= 3 hours alert
    if (st.vipHoursLeft !== null && st.vipHoursLeft > 0 && st.vipHoursLeft <= 3.0 && (!prev || !prev.vipWarned)) {
      st.vipWarned = true;
      await sendAlertMessage(cfg.alertsWebhookUrl, '⏳ MU Party Watchdog', null, {
        title: '⏳ Aviso de Vencimiento de VIP',
        color: 0xf59e0b,
        description: `⏳ **${st.character}**: VIP por vencer en **${st.vipHoursLeft}h** (\`${st.vipText}\`)`,
        timestamp: new Date().toISOString()
      });
    } else if (prev && prev.vipWarned && st.vipHoursLeft !== null && st.vipHoursLeft <= 3.0) {
      st.vipWarned = true;
    }
  }

  // Save updated account into state
  if (!state.accounts) state.accounts = {};
  state.accounts[acc.character] = st;
  state.lastCheckAt = new Date().toISOString();
  state.wafPausedUntil = 0;

  // Build full ordered list of all 6 accounts from state and update the Discord Live Board
  const orderedResults = cfg.accounts.map(a => state.accounts[a.character] || {
    character: a.character,
    role: a.role || 'Party',
    online: null,
    statusText: 'Verificando',
    server: '-',
    lastLogin: '-',
    vipHoursLeft: null
  });

  state.liveMessageId = await upsertLiveDiscordBoard(cfg.liveBoardWebhookUrl, state.liveMessageId, orderedResults);
  saveState(state);

  const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const off = st.online ? computeOfflevelRemaining(st.lastLogin, st.server) : null;
  console.log(`[${timeStr}] 🔐 Revisado ${st.character}: ${st.statusText} (${st.server})${off ? ` | /offlevel: ${off.formatted}` : ''}`);
}

function scheduleNextSingleAccount() {
  const waitMs = randomBetween(STAGGER_MIN_MS, STAGGER_MAX_MS);
  console.log(`⏱️  Siguiente cuenta en ${Math.round(waitMs / 1000)}s (ciclo completo 5–8 min sin ráfagas)...`);
  setTimeout(async () => {
    try {
      await checkNextAccountStep();
    } catch (e) {
      console.error('Staggered Watchdog error:', e.message);
    }
    scheduleNextSingleAccount();
  }, waitMs);
}

const isWatchMode = process.argv.includes('--watch');
if (isWatchMode) {
  console.log(`🛡️ MU Party Watchdog [MODO ESCALONADO SEGURO 5–8 MIN] iniciado (${NODE_ID})...`);
  checkNextAccountStep()
    .catch(console.error)
    .finally(() => scheduleNextSingleAccount());
} else {
  // Single pass checks 1 account cleanly
  checkNextAccountStep().catch(err => {
    console.error('Watchdog error:', err);
    process.exit(0);
  });
}
