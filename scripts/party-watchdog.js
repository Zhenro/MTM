const fs = require('fs');
const path = require('path');

const SECRET_FILE = path.join(__dirname, '..', 'data', 'accounts.secret.json');
const STATE_FILE = path.join(__dirname, '..', 'data', 'watchdog-state.json');
const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || 'https://mtm-g18b.onrender.com';
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const DEFAULT_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function loadAccountsConfig() {
  // Priority 1: Environment variable MTM_ACCOUNTS_JSON (for GitHub Actions Secrets / Render Env)
  if (process.env.MTM_ACCOUNTS_JSON) {
    try {
      const parsed = JSON.parse(process.env.MTM_ACCOUNTS_JSON);
      return {
        discordWebhookUrl: process.env.DISCORD_WATCHDOG_WEBHOOK || process.env.DISCORD_WEBHOOK_URL || Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8'),
        pollIntervalSeconds: Number(process.env.WATCHDOG_INTERVAL_SECONDS) || 120,
        accounts: Array.isArray(parsed) ? parsed : (parsed.accounts || [])
      };
    } catch (e) {
      console.error('Error parsing MTM_ACCOUNTS_JSON:', e.message);
    }
  }
  // Priority 2: Local secret file (ignored by git)
  if (fs.existsSync(SECRET_FILE)) {
    return JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8'));
  }
  return {
    discordWebhookUrl: Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8'),
    pollIntervalSeconds: 120,
    accounts: []
  };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { accounts: {}, lastCheckAt: null };
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return { accounts: {}, lastCheckAt: null };
  }
}

function saveState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
}

function stripTags(str) {
  return (str || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function extractUserCpField(html, labelText) {
  const escaped = labelText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*<\\/div>\\s*<div[^>]*>([\\s\\S]*?)<\\/div>`, 'i');
  const m = html.match(re);
  return m ? stripTags(m[1]) : '';
}

function parseVipExpiryHours(vipText) {
  // e.g., "VIP Master, Termina en 23/11/2026, 20:30"
  const m = (vipText || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const expDate = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), 0);
  return Number(((expDate - new Date()) / 3600000).toFixed(1));
}

// Persistent session cookies per account so we don't have to re-login every 2 minutes unless session expires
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

  // If session expired, re-login once
  if (!html.includes('Log Out') || !html.includes('Status:')) {
    cookie = await loginAccount(acc);
    cpRes = await fetch('https://webx.muthematrix.com/usercp', {
      headers: { 'User-Agent': UA, 'Cookie': cookie }
    });
    html = await cpRes.text();
  }

  const loggedIn = html.includes('Log Out') && html.includes('Status:');
  if (!loggedIn) {
    return {
      character: acc.character,
      ok: false,
      online: null,
      statusText: 'Login Failed',
      server: '-',
      vipText: '-',
      vipHoursLeft: null,
      checkedAt: new Date().toISOString()
    };
  }

  const statusText = extractUserCpField(html, 'Status:') || 'Unknown';
  const server = extractUserCpField(html, 'Servidor:') || '-';
  const lastLogin = extractUserCpField(html, 'Ultimo Ingreso:') || '-';
  const vipText = extractUserCpField(html, 'VIP Status:') || '-';
  const online = statusText.toLowerCase() === 'online';
  const vipHoursLeft = parseVipExpiryHours(vipText);

  return {
    character: acc.character,
    ok: true,
    online,
    statusText: online ? 'Online' : 'Offline',
    server: online ? server : 'Desconectado',
    lastLogin,
    vipText,
    vipHoursLeft,
    checkedAt: new Date().toISOString()
  };
}

async function sendDiscordAlert(webhookUrl, embed) {
  if (!webhookUrl) return;
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: '🚨 MU Party Watchdog (Live)',
        embeds: [embed]
      })
    });
    console.log(`Discord Watchdog alert sent (status ${res.status}): ${embed.title}`);
  } catch (e) {
    console.error('Error sending Discord Watchdog alert:', e.message);
  }
}

async function pushLiveStatusToRender(statuses) {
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
        checkedAt: new Date().toISOString(),
        statuses
      })
    });
    if (res.ok) {
      console.log(`☁️  Live Online/Offline status synced to Render (${statuses.filter(s => s.online).length}/${statuses.length} Online)`);
    }
  } catch (e) {
    console.warn('Could not push live status to Render:', e.message);
  }
}

async function runCheckCycle(sendInitialStatus = false) {
  const cfg = loadAccountsConfig();
  if (!cfg.accounts || cfg.accounts.length === 0) {
    console.error('No accounts configured for Watchdog.');
    return;
  }

  const prevState = loadState();
  const isFirstRun = Object.keys(prevState.accounts || {}).length === 0;
  const results = [];
  const dcAlerts = [];
  const reconnectNotices = [];
  const serverChangeNotices = [];
  const vipWarnings = [];

  for (const acc of cfg.accounts) {
    try {
      const st = await fetchUserCpStatus(acc);
      results.push(st);

      const prev = prevState.accounts ? prevState.accounts[acc.character] : null;

      if (st.ok) {
        if (prev && prev.online === true && st.online === false) {
          dcAlerts.push(`🔴 **${st.character}** SE DESCONECTÓ! (Pasó de **Online** en \`${prev.server}\` $\\rightarrow$ **OFFLINE**)`);
        } else if (prev && prev.online === false && st.online === true) {
          reconnectNotices.push(`🟢 **${st.character}** volvió a conectarse en **\`${st.server}\`**`);
        } else if (prev && prev.online === true && st.online === true && prev.server !== st.server && st.server !== '-') {
          serverChangeNotices.push(`🔄 **${st.character}** cambió de servidor: \`${prev.server}\` $\\rightarrow$ \`${st.server}\``);
        }

        // Also alert if already offline on first check
        if (!prev && st.online === false) {
          dcAlerts.push(`🔴 **${st.character}** está **OFFLINE** en este momento!`);
        }

        // Alert once when VIP has less than 3 hours remaining
        if (st.vipHoursLeft !== null && st.vipHoursLeft > 0 && st.vipHoursLeft <= 3.0 && (!prev || !prev.vipWarned)) {
          vipWarnings.push(`⏳ **${st.character}**: VIP por vencer en **${st.vipHoursLeft}h** (\`${st.vipText}\`)`);
          st.vipWarned = true;
        } else if (prev && prev.vipWarned && st.vipHoursLeft !== null && st.vipHoursLeft <= 3.0) {
          st.vipWarned = true;
        }
      }
    } catch (err) {
      console.error(`Error checking ${acc.character}:`, err.message);
    }
    await new Promise(r => setTimeout(r, 600));
  }

  // Persist new state
  const newState = {
    lastCheckAt: new Date().toISOString(),
    accounts: {}
  };
  for (const r of results) {
    const prev = prevState.accounts ? prevState.accounts[r.character] : null;
    newState.accounts[r.character] = r.ok ? r : (prev || r);
  }
  saveState(newState);

  // Sync sanitized online/offline status (NO credentials!) to Render Dashboard
  const sanitized = results.map(r => ({
    character: r.character,
    online: r.online,
    statusText: r.statusText,
    server: r.server,
    vipText: r.vipText,
    vipHoursLeft: r.vipHoursLeft,
    checkedAt: r.checkedAt
  }));
  await pushLiveStatusToRender(sanitized);

  const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const summaryLines = results.map(r => {
    const icon = r.online ? '🟢' : (r.online === false ? '🔴' : '⚠️');
    const srv = r.online ? `\`${r.server}\`` : '`OFFLINE`';
    return `${icon} **${r.character}** — ${r.statusText} (${srv})`;
  });

  // 1. CRITICAL DISCONNECT ALERT (immediate!)
  if (dcAlerts.length > 0) {
    await sendDiscordAlert(cfg.discordWebhookUrl, {
      title: '🚨 ALERTA DE DESCONEXIÓN — REVISAR PARTY AHORA',
      color: 0xef4444,
      description: dcAlerts.map(a => a.replace('$\\rightarrow$', '→')).join('\n'),
      fields: [
        { name: '📡 Estado en Vivo de las 5 Cuentas', value: summaryLines.join('\n') }
      ],
      footer: { text: `MU Party Watchdog • Chequeo cada 2 min (${timeStr})` },
      timestamp: new Date().toISOString()
    });
  }

  // 2. RECONNECT / SERVER CHANGE NOTICE
  if (reconnectNotices.length > 0 || serverChangeNotices.length > 0) {
    const msgs = [...reconnectNotices, ...serverChangeNotices].map(m => m.replace('$\\rightarrow$', '→'));
    await sendDiscordAlert(cfg.discordWebhookUrl, {
      title: '✅ Actualización de Conexión — Party Online',
      color: 0x10b981,
      description: msgs.join('\n'),
      fields: [
        { name: '📡 Estado en Vivo de las 5 Cuentas', value: summaryLines.join('\n') }
      ],
      footer: { text: `MU Party Watchdog • Tiempo Real (${timeStr})` },
      timestamp: new Date().toISOString()
    });
  }

  // 3. VIP EXPIRY WARNING
  if (vipWarnings.length > 0) {
    await sendDiscordAlert(cfg.discordWebhookUrl, {
      title: '⏳ Aviso de Vencimiento de VIP',
      color: 0xf59e0b,
      description: vipWarnings.join('\n'),
      footer: { text: `MU Party Watchdog • Prevención de DC por VIP` },
      timestamp: new Date().toISOString()
    });
  }

  // 4. Optional initial activation banner
  if ((sendInitialStatus || isFirstRun) && dcAlerts.length === 0) {
    await sendDiscordAlert(cfg.discordWebhookUrl, {
      title: '🛡️ Monitor de Desconexiones (Watchdog 2 min) — ACTIVADO',
      color: 0x3b82f6,
      description: 'Escaneando las 5 cuentas de la Party directamente en el Panel de Usuario cada **2 minutos** (sin esperar el corte de 1 hora).',
      fields: [
        { name: '📡 Estado Actual en Vivo (5/5)', value: summaryLines.join('\n') }
      ],
      footer: { text: 'MU Party Watchdog • Alertará al instante si alguna cuenta pasa a OFFLINE' },
      timestamp: new Date().toISOString()
    });
  }

  console.log(`[${timeStr}] Watchdog check done: ${results.map(r => `${r.character}:${r.statusText}(${r.server})`).join(' | ')}`);
}

const isWatchMode = process.argv.includes('--watch');
const sendInitial = process.argv.includes('--notify-start');

if (isWatchMode) {
  const cfg = loadAccountsConfig();
  const intervalMs = Math.max(60, cfg.pollIntervalSeconds || 120) * 1000;
  console.log(`🛡️ MU Party Watchdog started (polling 5 accounts every ${intervalMs / 1000}s)...`);
  runCheckCycle(sendInitial).catch(console.error);
  setInterval(() => {
    runCheckCycle(false).catch(console.error);
  }, intervalMs);
} else {
  runCheckCycle(sendInitial).catch(err => {
    console.error('Watchdog error:', err);
    process.exit(0);
  });
}
