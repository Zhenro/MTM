const fs = require('fs');
const path = require('path');
const os = require('os');

const SECRET_FILE = path.join(__dirname, '..', 'data', 'accounts.secret.json');
const STATE_FILE = path.join(__dirname, '..', 'data', 'watchdog-state.json');
const SESSIONS_FILE = path.join(__dirname, '..', 'data', 'sessions.secret.json');
const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || ''; // Empty = 100% Autonomous (No Render dependency!)
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const IS_BACKUP_NODE = process.argv.includes('--backup') || process.env.NODE_ROLE === 'backup';
const NODE_ID = `${os.hostname()}-${IS_BACKUP_NODE ? 'backup' : 'primary'}`;

const DEFAULT_ALERTS_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DEFAULT_BOARD_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3NDIyMTc5NDk5NzQ0MDY1NS9UZy1rSllOVnl5OFRhMzI5OENRU2NEd042ajNuSGlVQnB6MTdvVWFkZ21UQUFHX2NmQ0MwRzJ2Y1ZIbElCR1g2YWtlTw==';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MTM_UTC_OFFSET_HOURS = -5; // Mu The Matrix server clock (Colombia UTC-5)

// Safe-zone / town maps that indicate a character died or warped out of their farming spot
const TOWN_MAPS = new Set(['lorencia', 'noria', 'elbeland', 'devias', 'atlans', 'loren market', 'event square']);

// Hybrid Low-Footprint Timing Constants:
// - Public /rankings/onlineplayers/ checked every ~4-5 min (1 public GET for all 6 chars!)
// - Authenticated /usercp checked ONLY:
//     1) Once per account on cold boot (staggered 12-18s apart)
//     2) On-demand when a char disappears from /onlineplayers/ (to confirm real DC)
//     3) On-demand when a char reconnects (to refresh Ultimo Ingreso for /offlevel timer)
//     4) Gentle refresh every 4 hours (in case someone renewed /offlevel in <10s between cuts)
const PUBLIC_POLL_BASE_MS = 270 * 1000; // ~4.5 min average
const PUBLIC_POLL_JITTER_MS = 45 * 1000; // ±45s human jitter
const USERCP_REFRESH_HOURS = 4;
const WAF_COOLDOWN_MS = 20 * 60 * 1000; // 20-minute automatic circuit breaker on 403/429

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function randomBetween(minMs, maxMs) {
  return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

function loadAccountsConfig() {
  const defaultAlerts = Buffer.from(DEFAULT_ALERTS_WEBHOOK_B64, 'base64').toString('utf8');
  const defaultBoard = Buffer.from(DEFAULT_BOARD_WEBHOOK_B64, 'base64').toString('utf8');

  if (process.env.MTM_ACCOUNTS_JSON) {
    try {
      const parsed = JSON.parse(process.env.MTM_ACCOUNTS_JSON);
      return {
        alertsWebhookUrl: process.env.DISCORD_ALERTS_WEBHOOK || process.env.DISCORD_WEBHOOK_URL || defaultAlerts,
        liveBoardWebhookUrl: process.env.DISCORD_LIVE_BOARD_WEBHOOK || defaultBoard,
        repeatOfflineAlertMinutes: Number(process.env.REPEAT_OFFLINE_ALERT_MINUTES) || 5,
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
      repeatOfflineAlertMinutes: fileCfg.repeatOfflineAlertMinutes || 5
    };
  }
  return {
    alertsWebhookUrl: defaultAlerts,
    liveBoardWebhookUrl: defaultBoard,
    repeatOfflineAlertMinutes: 5,
    accounts: []
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { accounts: {}, liveMessageId: null, lastCheckAt: null, lastPublicCut: null, wafPausedUntil: 0 };
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return { accounts: {}, liveMessageId: null, lastCheckAt: null, lastPublicCut: null, wafPausedUntil: 0 };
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

// --- PUBLIC SCANNER (ZERO LOGINS): 1 single GET for all 6 characters ---
async function fetchPublicOnlinePlayers(accounts) {
  const res = await fetch('https://webx.muthematrix.com/rankings/onlineplayers/', {
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml'
    }
  });
  const html = await res.text();
  if (isWafBlocked(res, html)) {
    const err = new Error(`WAF_BLOCKED (${res.status})`);
    err.wafBlocked = true;
    throw err;
  }

  const cutMatch = html.match(/Ultima Actualizacion\s*@\s*([^<]+)/i);
  const cutTime = cutMatch ? cutMatch[1].trim() : null;

  const targetKeys = new Set(accounts.map(a => a.character.toLowerCase()));
  const foundMap = {};
  let totalParsedRows = 0;

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rMatch;
  while ((rMatch = rowRegex.exec(html)) !== null) {
    const tds = [];
    const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let tdMatch;
    while ((tdMatch = tdRegex.exec(rMatch[1])) !== null) {
      tds.push(tdMatch[1].replace(/<[^>]+>/g, '').trim());
    }
    if (tds.length >= 9) {
      totalParsedRows++;
      const key = tds[1].toLowerCase();
      if (targetKeys.has(key)) {
        foundMap[key] = {
          name: tds[1],
          online: true,
          map: tds[7],
          server: tds[8]
        };
      }
    }
  }

  // Sanity guard: if table didn't parse at least 50 players, treat as incomplete page
  if (totalParsedRows < 50) {
    return { ok: false, cutTime: null, foundMap: {} };
  }

  return { ok: true, cutTime, foundMap, totalParsedRows };
}

// --- ON-DEMAND /USERCP CHECKER (PERSISTENT COOKIES ON DISK) ---
const savedSessions = loadSavedSessions();

async function loginAccount(acc) {
  const initRes = await fetch('https://webx.muthematrix.com/login', {
    headers: { 'User-Agent': UA }
  });
  const initHtml = await initRes.text();
  if (isWafBlocked(initRes, initHtml)) {
    const err = new Error(`WAF_BLOCKED_LOGIN (${initRes.status})`);
    err.wafBlocked = true;
    throw err;
  }

  const setCookies = initRes.headers.getSetCookie ? initRes.headers.getSetCookie() : [initRes.headers.get('set-cookie')].filter(Boolean);
  const initCookie = setCookies.map(c => c.split(';')[0]).join('; ');

  // Brief human-like pause before submitting form
  await sleep(randomBetween(1200, 2500));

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

async function fetchUserCpStatusOnDemand(acc) {
  let cookie = savedSessions[acc.character];
  if (!cookie) {
    cookie = await loginAccount(acc);
  }

  let cpRes = await fetch('https://webx.muthematrix.com/usercp', {
    headers: { 'User-Agent': UA, 'Cookie': cookie }
  });
  let html = await cpRes.text();
  if (isWafBlocked(cpRes, html)) {
    const err = new Error(`WAF_BLOCKED_USERCP (${cpRes.status})`);
    err.wafBlocked = true;
    throw err;
  }

  // Only re-login if the persisted session expired
  if (!html.includes('Log Out') || !html.includes('usercp_info_text')) {
    await sleep(randomBetween(2000, 4000));
    cookie = await loginAccount(acc);
    cpRes = await fetch('https://webx.muthematrix.com/usercp', {
      headers: { 'User-Agent': UA, 'Cookie': cookie }
    });
    html = await cpRes.text();
    if (isWafBlocked(cpRes, html)) {
      const err = new Error(`WAF_BLOCKED_USERCP_RETRY (${cpRes.status})`);
      err.wafBlocked = true;
      throw err;
    }
  }

  if (!html.includes('Log Out') || !html.includes('usercp_info_text')) {
    return { ok: false };
  }

  const statusText = extractUserCpField(html, 'Status:');
  const server = extractUserCpField(html, 'Servidor:') || '-';
  const lastLogin = extractUserCpField(html, 'Ultimo Ingreso:') || '-';
  const vipText = extractUserCpField(html, 'VIP Status:') || '-';

  const lowerStatus = statusText.toLowerCase();
  if (lowerStatus !== 'online' && lowerStatus !== 'offline') {
    return { ok: false };
  }

  const online = lowerStatus === 'online';
  return {
    ok: true,
    online,
    server: online ? server : 'Desconectado',
    lastLogin,
    vipText,
    vipHoursLeft: parseVipExpiryHours(vipText),
    userCpCheckedAt: Date.now()
  };
}

// --- DISCORD LIVE BOARD (PATCHES SAME MESSAGE WITHOUT SPAM) ---
async function upsertLiveDiscordBoard(webhookUrl, existingMessageId, results, publicCutTime) {
  if (!webhookUrl) return existingMessageId;

  const onlineCount = results.filter(r => r.online === true).length;
  const totalCount = results.length;
  const allOnline = onlineCount === totalCount && totalCount > 0;
  const unixNow = Math.floor(Date.now() / 1000);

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
      const offlevel = computeOfflevelRemaining(r.lastLogin, r.server);
      let timerPart = `${ANSI_GREEN}ONLINE${ANSI_RESET}`;
      if (offlevel) {
        const timerColor = offlevel.isUrgent ? ANSI_RED : ANSI_GREEN;
        const warnIcon = offlevel.isUrgent ? ' ⚠️' : '';
        timerPart = `${ANSI_GREEN}ONLINE${ANSI_RESET}  ${ANSI_GRAY}|${ANSI_RESET}  ${timerColor}⏳ ${offlevel.formatted}${warnIcon}${ANSI_RESET}`;
      }
      const isTown = r.map && TOWN_MAPS.has(r.map.toLowerCase());
      const mapWarn = isTown ? `  ${ANSI_RED}[💀 ${r.map.toUpperCase()}]${ANSI_RESET}` : '';
      const vipPart = (r.vipHoursLeft !== null && r.vipHoursLeft <= 12)
        ? `  ${ANSI_YELLOW}(VIP ${r.vipHoursLeft}h)${ANSI_RESET}`
        : '';
      return `${dot} ${ANSI_WHITE}${nameLabel}${ANSI_RESET} ${timerPart}${mapWarn}${vipPart}`;
    } else if (r.online === false) {
      return `${dot} ${ANSI_WHITE}${nameLabel}${ANSI_RESET} ${ANSI_RED}OFFLINE — ¡REVISAR!${ANSI_RESET}`;
    } else {
      return `${dot} ${ANSI_WHITE}${nameLabel}${ANSI_RESET} ${ANSI_YELLOW}Verificando...${ANSI_RESET}`;
    }
  });

  const boardBlock = '```ansi\n' + tableLines.join('\n') + '\n```';

  const anyUrgentOfflevel = results.some(r => {
    if (r.online !== true) return false;
    const off = computeOfflevelRemaining(r.lastLogin, r.server);
    return off && off.isUrgent;
  });
  const anyInTown = results.some(r => r.online === true && r.map && TOWN_MAPS.has(r.map.toLowerCase()));

  const title = !allOnline
    ? `🔴 MONITOR EN VIVO — ALERTA DE DESCONEXIÓN (${onlineCount}/${totalCount} ONLINE)`
    : anyInTown
      ? `💀 MONITOR EN VIVO — POSIBLE MUERTE / EN CIUDAD (${onlineCount}/${totalCount} ONLINE)`
      : anyUrgentOfflevel
        ? `🟠 MONITOR EN VIVO — RENOVAR /OFFLEVEL PRONTO (${onlineCount}/${totalCount} ONLINE)`
        : `🟢 MONITOR EN VIVO — PARTY COMPLETA (${onlineCount}/${totalCount} ONLINE)`;

  const color = !allOnline || anyInTown ? 0xef4444 : (anyUrgentOfflevel ? 0xf59e0b : 0x10b981);

  const payload = {
    username: '📡 MU Party Monitor (En Vivo)',
    embeds: [
      {
        title,
        color,
        description: boardBlock + `⏱️ Último chequeo: <t:${unixNow}:R> • Corte público: \`${publicCutTime || 'En vivo'}\` • 🟢 >2h / 🔴 ≤2h \`/offlevel\``,
        footer: {
          text: 'Modo Seguro Anti-WAF (Escaneo público + /usercp bajo demanda • 16h VIP / 12h Normal)'
        },
        timestamp: new Date().toISOString()
      }
    ]
  };

  if (existingMessageId) {
    try {
      const res = await fetch(`${webhookUrl}/messages/${existingMessageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) return existingMessageId;
    } catch (e) {}
  }

  try {
    const res = await fetch(`${webhookUrl}?wait=true`, {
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

async function sendAlertMessage(webhookUrl, username, content, embed) {
  if (!webhookUrl) return;
  try {
    const body = { username, embeds: [embed] };
    if (content) body.content = content;
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (e) {
    console.error('Error sending Discord alert:', e.message);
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
    await fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/live-status`, {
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
  } catch (e) {}
}

let isChecking = false;

async function runHybridCheckCycle() {
  if (isChecking) return;
  isChecking = true;

  try {
    const cfg = loadAccountsConfig();
    if (!cfg.accounts || cfg.accounts.length === 0) return;

    const prevState = loadState();
    const nowMs = Date.now();

    // Circuit Breaker check: if WAF challenged us recently, stay completely quiet until cooldown ends
    if (prevState.wafPausedUntil && nowMs < prevState.wafPausedUntil) {
      const minsLeft = Math.ceil((prevState.wafPausedUntil - nowMs) / 60000);
      console.log(`🛑 [Circuit Breaker WAF] En pausa de seguridad por ${minsLeft} min más para proteger la IP.`);
      return;
    }

    // Failover leader check via Render
    const remoteLive = await fetchRemoteLiveStatus();
    if (remoteLive && remoteLive.liveMessageId && !prevState.liveMessageId) {
      prevState.liveMessageId = remoteLive.liveMessageId;
    }
    if (IS_BACKUP_NODE && remoteLive && remoteLive.checkedAt && remoteLive.nodeId && remoteLive.nodeId !== NODE_ID) {
      const ageSec = (nowMs - new Date(remoteLive.checkedAt).getTime()) / 1000;
      if (ageSec < 360) { // Wait 6 minutes before backup takes over (matches 4-5 min hybrid cadence)
        const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        console.log(`[${timeStr}] 💤 Standby (Backup): PC Principal (${remoteLive.nodeId}) activa hace ${Math.round(ageSec)}s.`);
        return;
      }
      console.log(`⚡ FAILOVER ACTIVADO: PC Principal inactiva hace ${Math.round(ageSec)}s. Tomando control desde Backup (${NODE_ID})!`);
    }

    // STEP 1: Single PUBLIC GET to /rankings/onlineplayers/ (ZERO LOGINS!)
    let pubScan = { ok: false, cutTime: prevState.lastPublicCut, foundMap: {} };
    try {
      pubScan = await fetchPublicOnlinePlayers(cfg.accounts);
    } catch (err) {
      if (err.wafBlocked) {
        console.warn(`⚠️ WAF detectado en /onlineplayers/ (${err.message}). Activando pausa de seguridad de 20 min.`);
        prevState.wafPausedUntil = nowMs + WAF_COOLDOWN_MS;
        saveState(prevState);
        return;
      }
      console.warn('Public onlineplayers fetch warning:', err.message);
    }

    const results = [];
    const dcAlerts = [];
    const stillOfflineReminders = [];
    const reconnectNotices = [];
    const mapDeathAlerts = [];
    const offlevelWarnings = [];
    const vipWarnings = [];

    const repeatIntervalMs = Math.max(2, cfg.repeatOfflineAlertMinutes || 5) * 60 * 1000;
    let userCpCallsThisCycle = 0;

    // STEP 2: Evaluate each character; ONLY call /usercp on-demand (staggered) when truly needed!
    for (const acc of cfg.accounts) {
      const key = acc.character.toLowerCase();
      const prev = prevState.accounts ? prevState.accounts[acc.character] : null;
      const pubEntry = pubScan.ok ? pubScan.foundMap[key] : null;

      // Decide whether this specific account needs an on-demand /usercp check right now:
      const missingInitialLoginTime = !prev || !prev.lastLogin || prev.lastLogin === '-';
      const missingFromPublicList = pubScan.ok && !pubEntry; // Possible DC! Confirm in real-time via /usercp
      const reconnectedInPublic = pubScan.ok && pubEntry && prev && prev.online === false; // Came back! Fetch new Ultimo Ingreso
      const staleUserCp = prev && prev.userCpCheckedAt && ((nowMs - prev.userCpCheckedAt) >= USERCP_REFRESH_HOURS * 3600000);
      // Limit gentle 4h refreshes to at most 1 account per cycle so we NEVER burst logins!
      const shouldDoGentleRefresh = staleUserCp && userCpCallsThisCycle === 0;

      const needsUserCp = missingInitialLoginTime || missingFromPublicList || reconnectedInPublic || shouldDoGentleRefresh;

      let curr = {
        character: acc.character,
        role: acc.role || 'Party',
        ok: true,
        online: pubEntry ? true : (prev ? prev.online : null),
        statusText: pubEntry ? 'Online' : (prev ? prev.statusText : 'Verificando'),
        server: (pubEntry && pubEntry.server !== 'OCULTO') ? pubEntry.server : (prev ? prev.server : 'MTM-VIP4'),
        map: (pubEntry && pubEntry.map !== 'OCULTO') ? pubEntry.map : (prev ? prev.map : null),
        lastLogin: prev ? prev.lastLogin : '-',
        vipText: prev ? prev.vipText : '-',
        vipHoursLeft: prev ? parseVipExpiryHours(prev.vipText) : null,
        userCpCheckedAt: prev ? prev.userCpCheckedAt : 0,
        checkedAt: new Date().toISOString()
      };

      if (needsUserCp) {
        // Stagger politely (10-16s between /usercp calls if >1 needed on cold boot)
        if (userCpCallsThisCycle > 0) {
          await sleep(randomBetween(10000, 16000));
        }
        try {
          userCpCallsThisCycle++;
          const reason = missingInitialLoginTime ? 'init' : (missingFromPublicList ? 'verify-DC' : (reconnectedInPublic ? 'reconnect' : '4h-refresh'));
          console.log(`🔐 [/usercp bajo demanda] ${acc.character} (motivo: ${reason})...`);
          const ucp = await fetchUserCpStatusOnDemand(acc);
          if (ucp.ok) {
            curr.online = ucp.online;
            curr.statusText = ucp.online ? 'Online' : 'Offline';
            curr.server = ucp.server;
            curr.lastLogin = ucp.lastLogin;
            curr.vipText = ucp.vipText;
            curr.vipHoursLeft = ucp.vipHoursLeft;
            curr.userCpCheckedAt = ucp.userCpCheckedAt;
          }
        } catch (err) {
          if (err.wafBlocked) {
            console.warn(`⚠️ WAF detectado en /usercp (${err.message}). Activando pausa de seguridad de 20 min.`);
            prevState.wafPausedUntil = nowMs + WAF_COOLDOWN_MS;
            saveState(prevState);
            return;
          }
          console.warn(`Error /usercp ${acc.character}:`, err.message);
        }
      }

      // --- TRANSITION & ALERT DETECTION ---
      if (curr.online === false) {
        if (prev && prev.online === true) {
          curr.offlineSinceMs = nowMs;
          curr.lastOfflineAlertMs = nowMs;
          dcAlerts.push(`🔴 **${curr.character}** SE DESCONECTÓ! (Confirmado en \`/usercp\` • Estaba en \`${prev.server}\`)`);
        } else if (prev && prev.online === false) {
          curr.offlineSinceMs = prev.offlineSinceMs || nowMs;
          curr.lastOfflineAlertMs = prev.lastOfflineAlertMs || nowMs;
          if (nowMs - curr.lastOfflineAlertMs >= repeatIntervalMs) {
            const minsDown = Math.max(1, Math.round((nowMs - curr.offlineSinceMs) / 60000));
            stillOfflineReminders.push(`🔴 **${curr.character}** sigue **OFFLINE** (lleva ~${minsDown} min desconectado)`);
            curr.lastOfflineAlertMs = nowMs;
          }
        } else if (!prev) {
          curr.offlineSinceMs = nowMs;
          curr.lastOfflineAlertMs = nowMs;
          dcAlerts.push(`🔴 **${curr.character}** está **OFFLINE** en este momento!`);
        }
      } else if (curr.online === true) {
        if (prev && prev.online === false) {
          const minsDown = prev.offlineSinceMs ? Math.max(1, Math.round((nowMs - prev.offlineSinceMs) / 60000)) : null;
          const downNote = minsDown ? ` *(estuvo offline ~${minsDown} min)*` : '';
          reconnectNotices.push(`🟢 **${curr.character}** volvió a conectarse en **\`${curr.server}\`**${downNote}`);
        }

        // Death / Town Warp Detection from /rankings/onlineplayers/!
        if (curr.map && TOWN_MAPS.has(curr.map.toLowerCase())) {
          const wasAlreadyInTown = prev && prev.map && TOWN_MAPS.has(prev.map.toLowerCase());
          if (!wasAlreadyInTown) {
            mapDeathAlerts.push(`💀 **${curr.character}** apareció en **\`${curr.map}\`** (antes: \`${(prev && prev.map) || 'Spot'}\`). ¡Posible muerte!`);
          }
        }

        // /offlevel <= 60 min alert
        const offlevel = computeOfflevelRemaining(curr.lastLogin, curr.server);
        const sameSession = prev && prev.lastLogin === curr.lastLogin;
        if (offlevel && offlevel.remainingMinutes <= 60 && !(sameSession && prev.offlevelWarned)) {
          offlevelWarnings.push(`⏰ **${curr.character}**: le queda **${offlevel.formatted}** de \`/offlevel\` (Ingreso: \`${curr.lastLogin}\`). ¡Renovar pronto!`);
          curr.offlevelWarned = true;
        } else if (sameSession && prev.offlevelWarned) {
          curr.offlevelWarned = true;
        }

        // VIP expiry <= 3 hours alert
        if (curr.vipHoursLeft !== null && curr.vipHoursLeft > 0 && curr.vipHoursLeft <= 3.0 && (!prev || !prev.vipWarned)) {
          vipWarnings.push(`⏳ **${curr.character}**: VIP por vencer en **${curr.vipHoursLeft}h** (\`${curr.vipText}\`)`);
          curr.vipWarned = true;
        } else if (prev && prev.vipWarned && curr.vipHoursLeft !== null && curr.vipHoursLeft <= 3.0) {
          curr.vipWarned = true;
        }
      }

      results.push(curr);
    }

    // STEP 3: Update the single Live Board in #status-1800
    const liveMessageId = await upsertLiveDiscordBoard(
      cfg.liveBoardWebhookUrl,
      prevState.liveMessageId,
      results,
      pubScan.cutTime || prevState.lastPublicCut
    );

    // STEP 4: Fire urgent alerts to #notify-1800 only on real events
    if (dcAlerts.length > 0) {
      await sendAlertMessage(cfg.alertsWebhookUrl, '🚨 ALERTA PARTY DC', '@here 🚨 **¡ATENCIÓN PARTY! DESCONEXIÓN CONFIRMADA**', {
        title: '🔴 DESCONEXIÓN DETECTADA',
        color: 0xef4444,
        description: dcAlerts.join('\n'),
        footer: { text: 'MU Party Watchdog (Modo Seguro Anti-WAF)' },
        timestamp: new Date().toISOString()
      });
    }

    if (stillOfflineReminders.length > 0 && dcAlerts.length === 0) {
      await sendAlertMessage(cfg.alertsWebhookUrl, '🚨 ALERTA PARTY DC', '🚨 **RECORDATORIO: PJ SIGUE OFFLINE**', {
        title: '⚠️ RECORDATORIO — PJ SIGUE DESCONECTADO',
        color: 0xf97316,
        description: stillOfflineReminders.join('\n'),
        timestamp: new Date().toISOString()
      });
    }

    if (mapDeathAlerts.length > 0) {
      await sendAlertMessage(cfg.alertsWebhookUrl, '💀 ALERTA MUERTE / CIUDAD', '@here 💀 **¡POSIBLE MUERTE EN PARTY!**', {
        title: '💀 PERSONAJE EN SAFE ZONE / CIUDAD',
        color: 0xdc2626,
        description: mapDeathAlerts.join('\n'),
        footer: { text: 'Detectado vía Mapa Público (/rankings/onlineplayers/)' },
        timestamp: new Date().toISOString()
      });
    }

    if (reconnectNotices.length > 0) {
      await sendAlertMessage(cfg.alertsWebhookUrl, '✅ MU Party Watchdog', null, {
        title: '🟢 Reconexión Confirmada',
        color: 0x10b981,
        description: reconnectNotices.join('\n'),
        timestamp: new Date().toISOString()
      });
    }

    if (offlevelWarnings.length > 0) {
      await sendAlertMessage(cfg.alertsWebhookUrl, '⏰ MU Offlevel Monitor', '@here ⏰ **RENOVAR `/offlevel` PRONTO**', {
        title: '⏰ Tiempo de /offlevel por agotarse (≤ 1 hora)',
        color: 0xf97316,
        description: offlevelWarnings.join('\n'),
        timestamp: new Date().toISOString()
      });
    }

    if (vipWarnings.length > 0) {
      await sendAlertMessage(cfg.alertsWebhookUrl, '⏳ MU Party Watchdog', null, {
        title: '⏳ Aviso de Vencimiento de VIP',
        color: 0xf59e0b,
        description: vipWarnings.join('\n'),
        timestamp: new Date().toISOString()
      });
    }

    // STEP 5: Persist state & sync sanitized status to Render
    const newState = {
      lastCheckAt: new Date().toISOString(),
      lastPublicCut: pubScan.cutTime || prevState.lastPublicCut,
      liveMessageId,
      wafPausedUntil: 0,
      accounts: {}
    };
    for (const r of results) {
      newState.accounts[r.character] = r;
    }
    saveState(newState);

    const sanitized = results.map(r => ({
      character: r.character,
      online: r.online,
      statusText: r.statusText,
      server: r.server,
      map: r.map,
      vipText: r.vipText,
      vipHoursLeft: r.vipHoursLeft,
      checkedAt: r.checkedAt
    }));
    await pushLiveStatusToRender(sanitized, liveMessageId);

    const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    console.log(`[${timeStr}] 🛡️ Hybrid Check (${results.filter(r => r.online).length}/${results.length} Online | /usercp calls: ${userCpCallsThisCycle} | cut: ${pubScan.cutTime || '-'})`);
  } finally {
    isChecking = false;
  }
}

// Schedule next check with organic human jitter (3m 45s to 5m 15s) instead of robotic exact clock intervals
function scheduleNextHybridCheck() {
  const delayMs = randomBetween(PUBLIC_POLL_BASE_MS - PUBLIC_POLL_JITTER_MS, PUBLIC_POLL_BASE_MS + PUBLIC_POLL_JITTER_MS);
  console.log(`⏱️  Próximo chequeo público programado en ${Math.round(delayMs / 1000)}s (Modo Seguro Anti-WAF)...`);
  setTimeout(async () => {
    try {
      await runHybridCheckCycle();
    } catch (e) {
      console.error('Hybrid Watchdog loop error:', e.message);
    }
    scheduleNextHybridCheck();
  }, delayMs);
}

const isWatchMode = process.argv.includes('--watch');
if (isWatchMode) {
  console.log(`🛡️ MU Party Watchdog [MODO HÍBRIDO SEGURO ANTI-WAF] iniciado (${NODE_ID})...`);
  runHybridCheckCycle()
    .catch(console.error)
    .finally(() => scheduleNextHybridCheck());
} else {
  runHybridCheckCycle().catch(err => {
    console.error('Watchdog error:', err);
    process.exit(0);
  });
}
