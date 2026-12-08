const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Zero-dependency .env loader
const ENV_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_PATH)) {
  const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || ''; // e.g., https://mtm-g18b.onrender.com
const IS_RENDER = Boolean(process.env.RENDER);
const TOP_LIMIT = 100; // Top 100 overall leaderboard
const TOP_PER_CLASS_LIMIT = 10; // Top 10 per each of the 16 classes

const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const CLASSES = [
  'wizard', 'knight', 'elf', 'summoner', 'gladiator', 'lord',
  'fighter', 'lancer', 'rune', 'slayer', 'crusher', 'lwizard',
  'lemuria', 'illusion', 'alchemist', 'crusader'
];

const FIXED_PARTY = ['aikoMe', 'AlcheFirex', 'LegnarDL', 'RuneLayz', 'Lockwood'];
const PARTY_3 = ['Th4natos', 'BICHOTAx', 'GALACTUS', 'MiaElf', 'Uzumaki'];
const PARTY_4 = ['Emito', 'DrHouse', 'Araqiel', 'ShukaKu', 'heydeNz'];
const PARTY_5 = ['SeitanMoon', 'VanessaLEM', 'xXCaRLoXx', 'NECROSIS', 'DmMakenso'];
const FIXED_TARGET_LEVEL = 1800;
const FIXED_START_LEVEL = 1750;
const DISCORD_SECRET_FILE = path.join(DATA_DIR, 'discord.secret.json');

function loadServerDiscordWebhook() {
  if (process.env.DISCORD_WEBHOOK_URL) return process.env.DISCORD_WEBHOOK_URL.trim();
  if (fs.existsSync(DISCORD_SECRET_FILE)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(DISCORD_SECRET_FILE, 'utf8'));
      const url = cfg.alertsWebhookUrl || cfg.discordWebhookUrl || cfg.webhookUrl || '';
      if (url && url.startsWith('http')) return url.trim();
    } catch (e) {}
  }
  return '';
}

const DEFAULT_CONFIG = {
  targetLevel: FIXED_TARGET_LEVEL,
  startLevel: FIXED_START_LEVEL,
  party: FIXED_PARTY,
  rivals: process.env.RIVAL_MEMBERS
    ? process.env.RIVAL_MEMBERS.split(',').map(s => s.trim()).filter(Boolean)
    : ['YABUSA', 'Naranja02', 'MAYLEN', 'Antimather', 'SMILLERS'],
  discordWebhookUrl: loadServerDiscordWebhook(),
  notifyOnUpdate: true,
  notifyOnStagnant: true,
  notifyOnOvertake: true,
  notifyOnLevelUp: true
};

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (e) {
      fileCfg = {};
    }
  }
  return {
    ...DEFAULT_CONFIG,
    rivals: Array.isArray(fileCfg.rivals) && fileCfg.rivals.length > 0 ? fileCfg.rivals : DEFAULT_CONFIG.rivals,
    party: FIXED_PARTY,
    targetLevel: FIXED_TARGET_LEVEL,
    startLevel: FIXED_START_LEVEL,
    discordWebhookUrl: loadServerDiscordWebhook() || fileCfg.discordWebhookUrl || ''
  };
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

function loadHistory() {
  if (!fs.existsSync(HISTORY_FILE)) {
    const empty = { snapshots: [], latestPlayers: [], lastFetchAt: null, lastWebUpdate: null, lastFetchSource: 'seed' };
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(empty, null, 2));
    return empty;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(parsed.latestPlayers) && parsed.latestPlayers.length > 260) {
      parsed.latestPlayers = parsed.latestPlayers.slice(0, 260);
    }
    return parsed;
  } catch (e) {
    return { snapshots: [], latestPlayers: [], lastFetchAt: null, lastWebUpdate: null, lastFetchSource: 'error' };
  }
}

function saveHistory(hist) {
  if (hist.snapshots && hist.snapshots.length > 300) {
    hist.snapshots = hist.snapshots.slice(-300);
  }
  if (Array.isArray(hist.latestPlayers) && hist.latestPlayers.length > 260) {
    hist.latestPlayers = hist.latestPlayers.slice(0, 260);
  }
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(hist, null, 2));
}

// Persistent Cloud Backup: allows cloud-sync worker to back up and restore full multi-cut history across Render redeploys
let isRestoringHistory = false;

// SSE Real-time clients
const sseClients = new Set();

function broadcastSSE(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (e) {
      sseClients.delete(res);
    }
  }
}

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
  'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1'
};

async function fetchDirectOrRelay(targetUrl) {
  // Strategy 1: Clean native fetch (no synthetic Sec-Fetch-* headers that trigger Cloudflare bot anomaly)
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
      },
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (res.ok) {
      const text = await res.text();
      if (text && text.includes('rankings-table')) {
        return { html: text, source: 'direct' };
      }
    }
  } catch (e) {}

  // Strategy 2: Classic Node https.get (OpenSSL TLS fingerprint)
  try {
    const text = await new Promise((resolve, reject) => {
      const req = https.get(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MuRaceTracker/2.5',
          'Accept': 'text/html,application/xhtml+xml'
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.setTimeout(12000, () => req.destroy(new Error('Timeout')));
    });
    if (text && text.includes('rankings-table')) {
      return { html: text, source: 'direct-https' };
    }
  } catch (e) {}

  // Strategy 3: AllOrigins Raw Relay
  try {
    const relayUrl = `https://api.allorigins.win/raw?url=${encodeURIComponent(targetUrl)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 14000);
    const res = await fetch(relayUrl, { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const text = await res.text();
      if (text && text.includes('rankings-table')) {
        return { html: text, source: 'relay-allorigins' };
      }
    }
  } catch (e) {}

  throw new Error('Cloudflare challenge on server IP');
}

function parseClassHtml(html, category) {
  const players = [];
  let webUpdateTime = null;

  const updateMatch = html.match(/Ultima Actualizacion\s*@\s*([^<]+)/i);
  if (updateMatch) {
    webUpdateTime = updateMatch[1].trim();
  }

  const generalSection = html.split('id="monthly"')[0] || html;

  const rowRegex = /<tr><td[^>]*>(\d+)<div[\s\S]*?<a href="([^"]+)">([^<]+)<\/a><\/td>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>([\d.]+)%<\/td>[\s\S]*?title="([^"]*)"/gi;
  let match;
  while ((match = rowRegex.exec(generalSection)) !== null) {
    const classRank = parseInt(match[1], 10);
    const profileUrl = match[2].trim();
    const name = match[3].trim();
    const className = match[4].trim();
    const level = parseInt(match[5], 10);
    const masterLevel = parseInt(match[6], 10);
    const reset = parseInt(match[7], 10);
    const gReset = parseInt(match[8], 10);
    const masterExp = parseFloat(match[9]);
    const country = match[10].trim();

    const totalLevel = level + masterLevel;
    const score = Number((totalLevel + (masterExp / 100)).toFixed(4));

    players.push({
      name,
      className,
      category,
      webClassRank: classRank,
      classRank,
      level,
      masterLevel,
      totalLevel,
      masterExp,
      score,
      reset,
      gReset,
      country,
      profileUrl
    });
  }

  // Recalculate true Race Class Rank ordered by Score (TotalLevel + MasterExp%), not by the website's Grand Resets!
  players.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.gReset !== a.gReset) return b.gReset - a.gReset;
    return b.reset - a.reset;
  });
  players.forEach((p, idx) => {
    p.classRank = idx + 1;
  });

  return { players, webUpdateTime };
}

async function sendDiscordWebhook(webhookUrl, payload) {
  if (!webhookUrl || !webhookUrl.startsWith('https://')) {
    return { ok: false, reason: 'No valid Discord Webhook URL configured', payload };
  }
  return new Promise((resolve) => {
    try {
      const urlObj = new URL(webhookUrl);
      const body = JSON.stringify(payload);
      const req = https.request({
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        headers: {
          'User-Agent': 'DiscordBot (https://github.com/Zhenro/MTM, 2.5.0)',
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      }, (res) => {
        let resp = '';
        res.on('data', d => resp += d);
        res.on('end', () => {
          const isOk = res.statusCode >= 200 && res.statusCode < 300;
          const is1015 = !isOk && res.statusCode === 429 && resp.includes('1015');
          let reason = undefined;
          if (!isOk) {
            if (is1015) {
              reason = 'Render Shared IP blocked by Cloudflare 1015';
            } else {
              reason = `HTTP ${res.statusCode}: ${resp.slice(0, 120)}`;
            }
          }
          resolve({
            ok: isOk,
            status: res.statusCode,
            cloudflare1015: is1015,
            fallbackUrl: is1015 ? webhookUrl : undefined,
            fallbackPayload: is1015 ? payload : undefined,
            reason,
            resp
          });
        });
      });
      req.on('error', (err) => resolve({ ok: false, reason: err.message }));
      req.write(body);
      req.end();
    } catch (err) {
      resolve({ ok: false, reason: err.message });
    }
  });
}

let lastNotifiedCut = null;

const CLASS_DISCORD_META = [
  { id: 'alchemist', title: '🧪 Alchemists' },
  { id: 'elf', title: '🏹 Elfs' },
  { id: 'gladiator', title: '⚔️ Gladiators' },
  { id: 'lord', title: '👑 Lords' },
  { id: 'rune', title: '🔮 Rune Wizards' },
  { id: 'crusader', title: '🛡️ Crusaders' },
  { id: 'knight', title: '🗡️ Knights' },
  { id: 'summoner', title: '🌀 Summoners' },
  { id: 'lancer', title: '🔱 Lancers' },
  { id: 'fighter', title: '🥊 Fighters' },
  { id: 'crusher', title: '🔫 Gun Crushers' },
  { id: 'illusion', title: '🥷 Illusion Knights' },
  { id: 'lwizard', title: '✨ Light Wizards' },
  { id: 'wizard', title: '⚡ Wizards' },
  { id: 'lemuria', title: '🔮 Lemuria Mages' },
  { id: 'slayer', title: '🗡️ Slayers' }
];

function buildClassRankingsEmbeds(dash) {
  const classTop10 = dash.classTop10 || {};
  const allFields = [];

  for (const cm of CLASS_DISCORD_META) {
    const list = (classTop10[cm.id] || []).slice(0, 10);
    if (list.length === 0) continue;

    const rows = list.map((p, idx) => {
      const pos = p.classRank || (idx + 1);
      const tag = p.isParty ? '🛡️' : (p.isRival ? '⚔️' : '  ');
      const rk = `#${pos}`.padEnd(3, ' ');
      const nm = (p.name || '').slice(0, 10).padEnd(10, ' ');
      const lv = String(p.totalLevel);
      const ex = `${(p.masterExp || 0).toFixed(2)}%`.padStart(6, ' ');
      const dl = p.lastDeltaExp > 0 ? `+${p.lastDeltaExp.toFixed(2)}%` : ' 0.00%';
      const bolCol = p.activeBol ? `💠${p.activeBol.tier}` : ' -  ';
      return `${tag}${rk} ${nm}|${lv}|${ex}|${dl}|${bolCol}`;
    });

    const block = '```text\n' +
      '   #  PERSONAJE |LVL | EXP% |CORTE |BOL\n' +
      '----------------------------------------\n' +
      rows.join('\n') +
      '\n```';

    allFields.push({
      name: `${cm.title} (Top ${list.length})`,
      value: block
    });
  }

  // Split 16 class fields into chunks of 4 fields per embed (~2100 chars each, well below Discord's 6000-char embed limit)
  const embeds = [];
  for (let i = 0; i < allFields.length; i += 4) {
    const chunk = allFields.slice(i, i + 4);
    const partNum = Math.floor(i / 4) + 1;
    const totalParts = Math.ceil(allFields.length / 4);
    embeds.push({
      title: `⚔️ Ranking por Raza — Top 10 de cada Clase (Parte ${partNum}/${totalParts})`,
      color: 0x6366f1,
      description: `Corte Oficial Web: **\`${dash.meta.lastWebUpdate || 'En Vivo'}\`** • (🛡️=Mi Party | ⚔️=Rival)`,
      fields: chunk,
      footer: {
        text: `Mu Race Command Center • Desglose 16 Razas (${partNum}/${totalParts})`
      },
      timestamp: new Date().toISOString()
    });
  }

  return embeds;
}

// Discord Interactive Bot (HTTP Interactions API - Zero external dependencies)
const DISCORD_APP_ID = process.env.DISCORD_APP_ID || '1574935235173425282';
const DISCORD_PUBLIC_KEY = process.env.DISCORD_PUBLIC_KEY || '6883945143b203e70919998488055cd6a1b6d1f06d649241564d5dfa7e708c89';

function verifyDiscordSignature(rawBodyBuffer, signatureHex, timestamp) {
  if (!signatureHex || !timestamp || !DISCORD_PUBLIC_KEY) return false;
  try {
    // Wrap 32-byte raw Ed25519 public key into DER SubjectPublicKeyInfo format for Node's built-in crypto
    const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const pubKeyDer = Buffer.concat([derPrefix, Buffer.from(DISCORD_PUBLIC_KEY, 'hex')]);
    const keyObject = crypto.createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBodyBuffer]);
    const signature = Buffer.from(signatureHex, 'hex');
    return crypto.verify(null, message, keyObject, signature);
  } catch (e) {
    console.error('Discord signature verification error:', e.message);
    return false;
  }
}

function buildInteractiveClassRankingMessage(classIdOrIndex = 0) {
  const dash = buildDashboardData();
  const classTop10 = dash.classTop10 || {};
  const totalPages = CLASS_DISCORD_META.length;

  let pageIdx = 0;
  if (typeof classIdOrIndex === 'number') {
    pageIdx = ((classIdOrIndex % totalPages) + totalPages) % totalPages;
  } else {
    const foundIdx = CLASS_DISCORD_META.findIndex(c => c.id === classIdOrIndex);
    pageIdx = foundIdx >= 0 ? foundIdx : 0;
  }

  const meta = CLASS_DISCORD_META[pageIdx];
  const list = (classTop10[meta.id] || []).slice(0, 10);
  const leader = list[0] || null;

  const rows = list.map((p, i) => {
    const pos = p.classRank || (i + 1);
    const prefix = pos === 1 ? '+ ' : '  ';
    const rk = `#${pos}`.padEnd(3, ' ');
    const nm = (p.name || '').slice(0, 11).padEnd(11, ' ');
    const lv = String(p.totalLevel);
    const ex = `${(p.masterExp || 0).toFixed(2)}%`.padStart(6, ' ');

    let diffStr = 'LÍDER (#1)';
    if (pos > 1 && leader) {
      const gapLvls = Math.max(0, leader.score - p.score);
      if (gapLvls >= 1) {
        diffStr = `-${gapLvls.toFixed(2)} lvls`;
      } else {
        diffStr = `-${(gapLvls * 100).toFixed(2)}%`;
      }
    }
    return `${prefix}${rk} ${nm} ${lv}  ${ex}  ${diffStr}`;
  });

  const tableBlock = '```diff\n' +
    '  Pos Personaje   Lvl   Exp %   Dif vs #1\n' +
    '----------------------------------------------\n' +
    (rows.length > 0 ? rows.join('\n') : '  Sin datos en esta raza todavía.') +
    '\n```';

  const prevIdx = (pageIdx - 1 + totalPages) % totalPages;
  const nextIdx = (pageIdx + 1) % totalPages;

  const selectOptions = CLASS_DISCORD_META.map((c, idx) => {
    const cList = classTop10[c.id] || [];
    const topName = cList[0] ? `#1 ${cList[0].name} (${cList[0].totalLevel})` : 'Sin datos';
    const cleanLabel = c.title.replace(/^[^\s]+\s+/, '');
    return {
      label: cleanLabel,
      value: String(idx),
      description: topName.slice(0, 50),
      default: idx === pageIdx
    };
  });

  return {
    embeds: [
      {
        title: `RANKING RAZA vs RAZA — ${meta.title.toUpperCase()}`,
        color: 0x10b981,
        description: `Corte Oficial: **\`${dash.meta.lastWebUpdate || 'En Vivo'}\`**\n${tableBlock}`,
        footer: {
          text: `Página ${pageIdx + 1} de ${totalPages} • Top 10 ${meta.title.replace(/^[^\s]+\s+/, '')} • Diferencia exacta vs #1`
        },
        timestamp: new Date().toISOString()
      }
    ],
    components: [
      {
        type: 1, // Action Row (Buttons)
        components: [
          {
            type: 2,
            style: 2, // Secondary gray button
            emoji: { name: '◀️' },
            custom_id: `class_page_${prevIdx}`
          },
          {
            type: 2,
            style: 1, // Primary blue button
            emoji: { name: '▶️' },
            custom_id: `class_page_${nextIdx}`
          },
          {
            type: 2,
            style: 2,
            label: 'Actualizar',
            emoji: { name: '🔄' },
            custom_id: `class_refresh_${pageIdx}`
          }
        ]
      },
      {
        type: 1, // Action Row (Select Menu)
        components: [
          {
            type: 3, // String Select Menu
            custom_id: 'class_select_menu',
            placeholder: `Elegir Raza (${meta.title})`,
            options: selectOptions
          }
        ]
      }
    ]
  };
}

function buildTacticalDiscordPayload(dash, config, alerts = []) {
  const avgScore = dash.partyMembers.reduce((acc, m) => acc + (m.score || 0), 0) / Math.max(1, dash.partyMembers.length);
  const avgLvl = Math.floor(avgScore);
  const avgExp = ((avgScore - avgLvl) * 100).toFixed(2);

  const partyLines = dash.partyMembers.map(p => {
    const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : `(\`0.00%\`)`;
    const bolTag = p.activeBol ? ` **[💠 BOL ${p.activeBol.tier}]**` : '';
    return `• **#${p.raceRank} ${p.name}** — Lvl **${p.totalLevel}** | Exp: **${(p.masterExp || 0).toFixed(2)}%** ${delta}${bolTag}`;
  });

  const topRivals = dash.competitors.slice(0, 5).map(p => {
    const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : `(\`0.00%\`)`;
    const bolTag = p.activeBol ? ` **[💠 BOL ${p.activeBol.tier}]**` : '';
    return `• **#${p.raceRank} ${p.name}** — Lvl **${p.totalLevel}** | Exp: **${p.masterExp.toFixed(2)}%** ${delta}${bolTag}`;
  });

  let intelSummary = '';
  if (dash.partyIntel) {
    const lines = [];
    if (dash.partyIntel.myPartyBaseDelta > 0) lines.push(`**Base + Lureo Party (+${dash.partyIntel.myPartyBaseDelta.toFixed(2)}%)**`);
    if (dash.partyIntel.rivalPartyBaseDelta > 0) lines.push(`**Base + Lureo Rival (+${dash.partyIntel.rivalPartyBaseDelta.toFixed(2)}%)**`);
    if (dash.partyIntel.party3BaseDelta > 0) lines.push(`**Base + Lureo Party 3 (+${dash.partyIntel.party3BaseDelta.toFixed(2)}%)**`);
    if (dash.partyIntel.party4BaseDelta > 0) lines.push(`**Base + Lureo Party 4 (+${dash.partyIntel.party4BaseDelta.toFixed(2)}%)**`);
    if (dash.partyIntel.party5BaseDelta > 0) lines.push(`**Base + Lureo Party 5 (+${dash.partyIntel.party5BaseDelta.toFixed(2)}%)**`);
    if (lines.length > 0) {
      intelSummary = '\n' + lines.join('\n');
    }
  }

  // Top 20 Unified Table inside a compact monospace block with BOL column (kept strictly under Discord's 1024-char field limit)
  const top20 = (dash.leaderboard || []).slice(0, 20);
  const tableRows = top20.map(p => {
    const tag = p.isParty ? '🛡️' : (p.isRival ? '⚔️' : '  ');
    const rk = `#${p.raceRank}`.padEnd(3, ' ');
    const nm = (p.name || '').slice(0, 10).padEnd(10, ' ');
    const lv = String(p.totalLevel);
    const ex = `${(p.masterExp || 0).toFixed(2)}%`.padStart(6, ' ');
    const dl = p.lastDeltaExp > 0 ? `+${p.lastDeltaExp.toFixed(2)}%` : ' 0.00%';
    const bolCol = p.activeBol ? `💠${p.activeBol.tier}` : ' -  ';
    return `${tag}${rk} ${nm}|${lv}|${ex}|${dl}|${bolCol}`;
  });

  const top20Block = '```text\n' +
    '   #  PERSONAJE |LVL | EXP% |CORTE |BOL\n' +
    '----------------------------------------\n' +
    tableRows.join('\n') +
    '\n```';

  const fields = [
    {
      name: '🛡️ Mi Party (5 Integrantes)',
      value: partyLines.join('\n') || 'Sin datos'
    },
    {
      name: '⚔️ Rivales Directos Cercanos',
      value: topRivals.join('\n') || 'Sin datos'
    },
    {
      name: '🏆 Tabla Top 20 de la Carrera (🛡️=Party | ⚔️=Rival)',
      value: top20Block
    }
  ];

  if (alerts && alerts.length > 0) {
    fields.push({
      name: '🔔 Alertas Tácticas del Corte',
      value: alerts.slice(0, 8).join('\n')
    });
  }

  return {
    username: 'MU Race Command Center',
    embeds: [
      {
        title: `🔥 Reporte Táctico de Carrera — Rumbo a Nivel ${config.targetLevel}`,
        color: alerts && alerts.length > 0 ? 0xf59e0b : 0x10b981,
        description: `Corte Oficial Web: **\`${dash.meta.lastWebUpdate || 'En Vivo'}\`** • Promedio Party: **Lvl ${avgLvl} (${avgExp}%)**${intelSummary}`,
        fields,
        footer: {
          text: 'Mu Race Command Center • Top 100 Tracker'
        },
        timestamp: new Date().toISOString()
      }
    ]
  };
}

async function sendFullTacticalDiscordReport(webhookUrl, dash, config, alerts = []) {
  const mainPayload = buildTacticalDiscordPayload(dash, config, alerts);
  const res1 = await sendDiscordWebhook(webhookUrl, mainPayload);
  return {
    ...res1,
    fallbackPayloads: res1.cloudflare1015 ? [mainPayload] : undefined
  };
}

// Process a newly fetched or ingested Top 100 player list
async function processNewTop100(topPlayers, detectedWebUpdate, fetchSource = 'direct', forceSnapshot = false, fetchedCategories = null) {
  const config = loadConfig();
  const history = loadHistory();

  // ZERO-PLAYER GUARD: Never overwrite valid history if topPlayers is empty!
  if (!Array.isArray(topPlayers) || topPlayers.length === 0) {
    return {
      status: 'blocked_or_empty',
      recordedSnapshot: false,
      webUpdateTime: history.lastWebUpdate,
      totalPlayers: (history.latestPlayers || []).length,
      message: 'Scan returned 0 players (Cloudflare protection); preserved existing Top 100 data.'
    };
  }

  // ATOMIC PARTY & RIVAL CLASS REQUIREMENT:
  // Our party + top rivals span: elf, alchemist, lord, rune, gladiator, crusader, knight.
  // If fetchedCategories is provided and ANY of our 5 party classes failed to download,
  // REJECT the partial scan completely so we never mix 22:35 data for elf/crusader with 21:30 cached data for alchemist/lord/rune/gladiator!
  const REQUIRED_PARTY_CLASSES = ['elf', 'alchemist', 'lord', 'rune', 'gladiator'];
  if (fetchedCategories) {
    const missingRequired = REQUIRED_PARTY_CLASSES.filter(c => !fetchedCategories.has(c));
    if (missingRequired.length > 0 || fetchedCategories.size < 12) {
      console.warn(`⚠️ Partial scan rejected (fetched ${fetchedCategories.size}/16 classes; missing: ${missingRequired.join(', ')}). Waiting for complete scan.`);
      return {
        status: 'partial_blocked',
        recordedSnapshot: false,
        webUpdateTime: history.lastWebUpdate,
        totalPlayers: (history.latestPlayers || []).length,
        message: `Escaneo incompleto desde IP de Render (${fetchedCategories.size}/16 razas); esperando escaneo completo de las 16 razas para no mezclar cortes.`
      };
    }
  }

  const combinedPlayers = [...topPlayers];
  combinedPlayers.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.gReset !== a.gReset) return b.gReset - a.gReset;
    return b.reset - a.reset;
  });

  // Assign true overall raceRank and true classRank across all combined players
  const classRankCounters = {};
  combinedPlayers.forEach((p, idx) => {
    p.raceRank = idx + 1;
    const cat = p.category || '-';
    classRankCounters[cat] = (classRankCounters[cat] || 0) + 1;
    p.classRank = classRankCounters[cat];
  });

  // Retain Overall Top 100 PLUS Top 10 of each of the 16 classes (so every class tab always has its full Top 10!)
  const trimmedPlayers = combinedPlayers.filter(p => p.raceRank <= TOP_LIMIT || p.classRank <= TOP_PER_CLASS_LIMIT);

  const nowIso = new Date().toISOString();
  const webUpdateChanged = Boolean(detectedWebUpdate && detectedWebUpdate !== history.lastWebUpdate);
  const isFirstSnapshot = !history.snapshots || history.snapshots.length === 0;
  const prevSnapshot = !isFirstSnapshot ? history.snapshots[history.snapshots.length - 1] : null;

  let trackedDataChanged = false;
  if (prevSnapshot && prevSnapshot.players) {
    for (const p of trimmedPlayers) {
      const prevP = prevSnapshot.players[p.name.toLowerCase()];
      if (prevP && prevP.score !== p.score) {
        trackedDataChanged = true;
        break;
      }
    }
  }

  const alerts = [];
  const stagnantNames = [];
  const shouldAppendSnap = isFirstSnapshot || webUpdateChanged || trackedDataChanged;

  if (shouldAppendSnap || forceSnapshot) {
    const compactPlayers = {};
    trimmedPlayers.forEach((p) => {
      compactPlayers[p.name.toLowerCase()] = {
        name: p.name,
        totalLevel: p.totalLevel,
        masterLevel: p.masterLevel,
        masterExp: p.masterExp,
        score: p.score,
        raceRank: p.raceRank
      };
    });

    if (prevSnapshot && (webUpdateChanged || trackedDataChanged)) {
      const partySet = new Set(config.party.map(n => n.toLowerCase()));
      const stagnantMembers = [];
      const levelUpMembers = [];

      for (const memberName of config.party) {
        const key = memberName.toLowerCase();
        const curr = compactPlayers[key];
        const prev = prevSnapshot.players[key];
        if (!curr || !prev) continue;

        const diffScore = Number((curr.score - prev.score).toFixed(4));
        const diffExpPoints = Number((diffScore * 100).toFixed(2));

        if (curr.totalLevel > prev.totalLevel) {
          levelUpMembers.push(`🎉 **${curr.name}** subió a **Nivel ${curr.totalLevel}** (${curr.masterExp.toFixed(2)}%)!`);
        }

        if (diffExpPoints <= 0.001 && curr.totalLevel < config.targetLevel) {
          stagnantNames.push(curr.name);
          stagnantMembers.push(`⚠️ **${curr.name}** ganó \`0.00%\` en este corte (Lvl ${curr.totalLevel} - ${curr.masterExp.toFixed(2)}%). ¡Verificar spot/DC!`);
        }
      }

      const overtakeAlerts = [];
      for (const p of trimmedPlayers.slice(0, 25)) {
        const key = p.name.toLowerCase();
        if (partySet.has(key)) continue;
        const prevRival = prevSnapshot.players[key];
        if (!prevRival) continue;

        for (const memberName of config.party) {
          const mKey = memberName.toLowerCase();
          const currM = compactPlayers[mKey];
          const prevM = prevSnapshot.players[mKey];
          if (currM && prevM && prevRival.score < prevM.score && p.score > currM.score) {
            overtakeAlerts.push(`🚨 **${p.name}** (#${p.raceRank}, Lvl ${p.totalLevel} - ${p.masterExp.toFixed(2)}%) superó a **${currM.name}**!`);
          }
        }
      }

      if (config.notifyOnLevelUp && levelUpMembers.length > 0) alerts.push(...levelUpMembers);
      if (config.notifyOnStagnant && stagnantMembers.length > 0) alerts.push(...stagnantMembers);
      if (config.notifyOnOvertake && overtakeAlerts.length > 0) alerts.push(...overtakeAlerts);
    }

    if (shouldAppendSnap) {
      history.snapshots.push({
        timestamp: nowIso,
        webUpdateTime: detectedWebUpdate || nowIso,
        players: compactPlayers
      });
    }
  }

  history.latestPlayers = trimmedPlayers;
  history.lastFetchAt = nowIso;
  history.lastFetchSource = fetchSource;
  if (detectedWebUpdate) {
    history.lastWebUpdate = detectedWebUpdate;
  }

  saveHistory(history);

  const dashboardState = buildDashboardData();

  // Send ONLY the full Tactical Report (with Top 20) once per new web cut.
  // NOTE: When fetchSource === 'remote-ingest', cloud-sync.js handles sending the single Discord report directly,
  // so we do NOT broadcastSSE('discord_relay') nor send from Render during remote-ingest to guarantee ZERO duplicate messages!
  const cutId = detectedWebUpdate || nowIso;
  if (!isFirstSnapshot && (webUpdateChanged || trackedDataChanged) && lastNotifiedCut !== cutId && history.lastDiscordNotifiedCut !== cutId) {
    lastNotifiedCut = cutId;
    history.lastDiscordNotifiedCut = cutId;
    saveHistory(history);

    if (fetchSource !== 'remote-ingest' && config.discordWebhookUrl && (config.notifyOnUpdate || alerts.length > 0)) {
      const dRes = await sendFullTacticalDiscordReport(config.discordWebhookUrl, dashboardState, config, alerts);
      history.lastDiscordDirectOk = Boolean(dRes.ok);
      saveHistory(history);
    }
  }

  // If REMOTE_SYNC_URL is configured, sync data to Render
  if (REMOTE_SYNC_URL && !IS_RENDER && fetchSource !== 'remote-ingest') {
    pushToRemoteRender(trimmedPlayers, detectedWebUpdate).catch(() => {});
  }

  broadcastSSE('update', {
    webUpdateChanged,
    stagnantNames,
    alerts,
    state: dashboardState
  });

  return {
    status: 'ok',
    source: fetchSource,
    recordedSnapshot: shouldAppendSnap,
    webUpdateTime: history.lastWebUpdate,
    discordSentByServer: Boolean(history.lastDiscordDirectOk && history.lastDiscordNotifiedCut === cutId),
    totalPlayers: trimmedPlayers.length,
    alerts
  };
}

async function pushToRemoteRender(players, webUpdateTime) {
  if (!REMOTE_SYNC_URL) return;
  const endpoint = `${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/ingest`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Pin': ADMIN_PIN
      },
      body: JSON.stringify({
        adminPin: ADMIN_PIN,
        webUpdateTime,
        players: players.slice(0, TOP_LIMIT)
      })
    });
    if (res.ok) {
      console.log(`☁️  Top 100 sincronizado automáticamente hacia Render (${REMOTE_SYNC_URL})`);
    }
  } catch (e) {
    console.warn(`⚠️ No se pudo sincronizar con Render (${e.message})`);
  }
}

let isScraping = false;
let lastDiscordTestAt = 0;

async function scrapeAllRankings(forceFull = false) {
  if (isScraping) return { status: 'busy' };
  isScraping = true;

  try {
    const history = loadHistory();

    // SMART POLLING STEP 1: Probe 'elf' first
    let probeResult;
    try {
      probeResult = await fetchDirectOrRelay('https://webx.muthematrix.com/rankings/characters/class/elf/');
    } catch (probeErr) {
      isScraping = false;
      console.warn('⚠️ Probe blocked by Cloudflare, preserving cached Top 100:', probeErr.message);
      return {
        status: 'cached_fallback',
        recordedSnapshot: false,
        webUpdateTime: history.lastWebUpdate,
        totalPlayers: (history.latestPlayers || []).length,
        message: 'Usando Top 100 en caché (IP de Render desafiada por Cloudflare; usa Sync Local o espera próximo ciclo).'
      };
    }

    const probeParsed = parseClassHtml(probeResult.html, 'elf');
    const detectedWebUpdate = probeParsed.webUpdateTime;
    const webUpdateChanged = Boolean(detectedWebUpdate && detectedWebUpdate !== history.lastWebUpdate);
    const hasExistingData = Array.isArray(history.latestPlayers) && history.latestPlayers.length >= 10;

    if (!forceFull && !webUpdateChanged && hasExistingData) {
      history.lastFetchAt = new Date().toISOString();
      saveHistory(history);
      isScraping = false;
      return {
        status: 'cached',
        source: probeResult.source,
        recordedSnapshot: false,
        webUpdateTime: history.lastWebUpdate,
        totalPlayers: history.latestPlayers.length,
        alerts: []
      };
    }

    // SMART POLLING STEP 2: Fetch remaining 15 classes with Priority Classes FIRST (alchemist, lord, rune, gladiator)
    const playerMap = new Map();
    const fetchedCategories = new Set();
    const classCutTimes = { elf: detectedWebUpdate };
    if (probeParsed.players.length > 0) {
      fetchedCategories.add('elf');
      for (const p of probeParsed.players) {
        playerMap.set(p.name.toLowerCase(), p);
      }
    }

    const priorityOrder = [
      'alchemist', 'lord', 'rune', 'gladiator', 'crusader', 'knight',
      'lancer', 'fighter', 'summoner', 'illusion', 'crusher', 'lwizard',
      'wizard', 'lemuria', 'slayer'
    ];

    async function fetchCategoryWithRetry(cat, retries = 2) {
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          if (attempt > 0) {
            await new Promise(r => setTimeout(r, 600 * attempt));
          }
          const r = await fetchDirectOrRelay(`https://webx.muthematrix.com/rankings/characters/class/${cat}/`);
          const parsed = parseClassHtml(r.html, cat);
          if (parsed.players.length > 0) {
            return parsed;
          }
        } catch (err) {}
      }
      return { players: [], webUpdateTime: null };
    }

    // Fetch in smaller batches of 2 with a 350ms pause to avoid Cloudflare burst rate-limit after class #7
    for (let i = 0; i < priorityOrder.length; i += 2) {
      const batch = priorityOrder.slice(i, i + 2);
      const results = await Promise.all(batch.map(cat => fetchCategoryWithRetry(cat, 2)));

      for (let j = 0; j < batch.length; j++) {
        const cat = batch[j];
        const res = results[j];
        if (res.players.length > 0) {
          fetchedCategories.add(cat);
          if (res.webUpdateTime) classCutTimes[cat] = res.webUpdateTime;
          for (const p of res.players) {
            playerMap.set(p.name.toLowerCase(), p);
          }
        }
      }
      if (i + 2 < priorityOrder.length) {
        await new Promise(r => setTimeout(r, 350));
      }
    }

    const criticalClasses = ['elf', 'alchemist', 'lord', 'rune', 'gladiator', 'crusader'];
    const staleCats = criticalClasses.filter(c => history.lastWebUpdate && classCutTimes[c] === history.lastWebUpdate);
    if (!forceFull && staleCats.length > 0) {
      isScraping = false;
      return {
        status: 'waiting_staggered_cache',
        recordedSnapshot: false,
        webUpdateTime: history.lastWebUpdate,
        totalPlayers: (history.latestPlayers || []).length,
        message: `Esperando actualización de caché en razas: ${staleCats.join(', ')}`
      };
    }

    const allPlayers = Array.from(playerMap.values());

    // ZERO-PLAYER GUARD: If fewer than 10 players came back, do NOT overwrite existing cache
    if (allPlayers.length < 10 && hasExistingData) {
      isScraping = false;
      return {
        status: 'partial_blocked',
        recordedSnapshot: false,
        webUpdateTime: history.lastWebUpdate,
        totalPlayers: history.latestPlayers.length,
        message: 'Escaneo parcial bloqueado por Cloudflare; Top 100 previo intacto.'
      };
    }

    allPlayers.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.gReset !== a.gReset) return b.gReset - a.gReset;
      return b.reset - a.reset;
    });

    // Pass all fetched players + fetchedCategories so processNewTop100 merges any missing class seamlessly
    const outcome = await processNewTop100(allPlayers, detectedWebUpdate, probeResult.source, forceFull, fetchedCategories);
    isScraping = false;
    return outcome;
  } catch (err) {
    isScraping = false;
    console.error('Scrape error:', err.message);
    const history = loadHistory();
    return {
      status: 'error',
      error: err.message,
      webUpdateTime: history.lastWebUpdate,
      totalPlayers: (history.latestPlayers || []).length
    };
  }
}

function parseWebCutDate(webUpdateTimeStr, fallbackIso) {
  // Parses "21/11/2026, 11:35" -> Date object
  if (typeof webUpdateTimeStr === 'string') {
    const m = webUpdateTimeStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})/);
    if (m) {
      return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), 0);
    }
  }
  return fallbackIso ? new Date(fallbackIso) : null;
}

function getCutGapHours(snapA, snapB) {
  if (!snapA || !snapB) return 1.0;
  const dA = parseWebCutDate(snapA.webUpdateTime, snapA.timestamp);
  const dB = parseWebCutDate(snapB.webUpdateTime, snapB.timestamp);
  if (!dA || !dB) return 1.0;
  return Math.max(0.2, Math.abs(dB - dA) / 3600000);
}

// Calibrated for Mu The Matrix Additive EXP System:
// Requires BOTH a meaningful absolute margin (>= +0.12% EXP above party median)
// AND a relative jump (>= +14%) so natural killer / last-hit EXP fluctuations never trigger false BOL 50%.
function classifyBolFromRatio(ratio, deltaExp, gapHours = 1.0, baseDelta = null) {
  if (!deltaExp || deltaExp <= 0.15 || deltaExp > 12.0 || gapHours > 2.2 || !ratio || ratio < 1.14) {
    return null;
  }
  if (baseDelta !== null && (deltaExp - baseDelta) < 0.12) {
    return null;
  }
  const boostPct = Math.round((ratio - 1) * 100);
  if (ratio >= 1.38) {
    return {
      tier: '200%',
      label: `⚡ BOL 200% (+${boostPct}%)`,
      shortLabel: `BOL 200% (+${boostPct}%)`,
      color: 'rose',
      boostPct,
      ratio: Number(ratio.toFixed(2))
    };
  }
  if (ratio >= 1.21) {
    return {
      tier: '100%',
      label: `🔥 BOL 100% (+${boostPct}%)`,
      shortLabel: `BOL 100% (+${boostPct}%)`,
      color: 'amber',
      boostPct,
      ratio: Number(ratio.toFixed(2))
    };
  }
  return {
    tier: '50%',
    label: `🧪 BOL 50% (+${boostPct}%)`,
    shortLabel: `BOL 50% (+${boostPct}%)`,
    color: 'indigo',
    boostPct,
    ratio: Number(ratio.toFixed(2))
  };
}

// Uses MEDIAN of active party members so 1 slower/AFK member never drags the baseline down
function computeGroupBaselineDelta(deltas) {
  const positive = deltas.filter(d => typeof d === 'number' && d > 0.10).sort((a, b) => a - b);
  if (positive.length === 0) return null;
  const mid = Math.floor(positive.length / 2);
  if (positive.length % 2 === 1) {
    return Number(positive[mid].toFixed(2));
  }
  return Number(((positive[mid - 1] + positive[mid]) / 2).toFixed(2));
}

function buildDashboardData() {
  const config = loadConfig();
  const history = loadHistory();
  const partySet = new Set(config.party.map(n => n.toLowerCase()));
  const rivalSet = new Set(config.rivals.map(n => n.toLowerCase()));

  const snapshots = history.snapshots || [];

  // Deduplicate snapshots by webUpdateTime FIRST so prevSnap is ALWAYS the previous distinct web cut!
  const uniqueSnapshots = [];
  const seenCuts = new Set();
  for (const s of snapshots) {
    const cutKey = s.webUpdateTime || s.timestamp;
    if (!seenCuts.has(cutKey) || uniqueSnapshots.length === 0) {
      seenCuts.add(cutKey);
      uniqueSnapshots.push(s);
    } else {
      uniqueSnapshots[uniqueSnapshots.length - 1] = s;
    }
  }

  const prevSnap = uniqueSnapshots.length >= 2 ? uniqueSnapshots[uniqueSnapshots.length - 2] : (uniqueSnapshots[0] || null);
  const firstSnap = uniqueSnapshots.length >= 1 ? uniqueSnapshots[0] : null;
  const latestSnap = uniqueSnapshots.length >= 1 ? uniqueSnapshots[uniqueSnapshots.length - 1] : null;

  const hoursSinceFirst = (firstSnap && latestSnap && latestSnap !== firstSnap)
    ? getCutGapHours(firstSnap, latestSnap)
    : null;

  const hoursSincePrev = (prevSnap && latestSnap && latestSnap !== prevSnap)
    ? getCutGapHours(prevSnap, latestSnap)
    : null;

  // Fallback recovery: if latestPlayers was ever empty but latestSnap has players, recover from snapshot
  let rawPlayers = Array.isArray(history.latestPlayers) ? history.latestPlayers : [];
  if (rawPlayers.length === 0 && latestSnap && latestSnap.players) {
    rawPlayers = Object.values(latestSnap.players).sort((a, b) => b.score - a.score).map((sp, i) => ({
      name: sp.name,
      className: sp.className || 'Top Competitor',
      category: sp.category || '-',
      classRank: sp.classRank || (i + 1),
      level: 400,
      masterLevel: sp.masterLevel || (sp.totalLevel - 400),
      totalLevel: sp.totalLevel,
      masterExp: sp.masterExp,
      score: sp.score,
      raceRank: sp.raceRank || (i + 1),
      reset: sp.reset || 0,
      gReset: sp.gReset || 0,
      profileUrl: `https://webx.muthematrix.com/rankings/characters/`
    }));
  }

  const classCounters = {};
const PVP_SERVERS = new Set(['MTM-1', 'MTM-2', 'MTM-3']);

  const enrichedPlayers = rawPlayers.map((p, idx) => {
    const key = p.name.toLowerCase();
    const isParty = partySet.has(key);
    const isRival = rivalSet.has(key);
    const raceRank = p.raceRank || (idx + 1);
    const cat = p.category || '-';
    classCounters[cat] = (classCounters[cat] || 0) + 1;
    const trueClassRank = classCounters[cat];

    const locInfo = history.rivalLocations && history.rivalLocations.byChar
      ? history.rivalLocations.byChar[key]
      : null;
    const currentServer = locInfo ? locInfo.server : null;
    const currentMap = locInfo ? locInfo.map : null;
    const isInPvpServer = Boolean(currentServer && PVP_SERVERS.has(currentServer.toUpperCase()));

    const prevData = prevSnap && prevSnap.players ? prevSnap.players[key] : null;
    const firstData = firstSnap && firstSnap.players ? firstSnap.players[key] : null;

    const lastDeltaExp = prevData ? Number(((p.score - prevData.score) * 100).toFixed(2)) : 0;
    const lastDeltaRank = prevData ? (prevData.raceRank - raceRank) : 0;
    const sessionDeltaExp = firstData ? Number(((p.score - firstData.score) * 100).toFixed(2)) : 0;

    let expPerHour = null;
    if (hoursSincePrev && lastDeltaExp > 0) {
      expPerHour = Number((lastDeltaExp / hoursSincePrev).toFixed(2));
    } else if (hoursSinceFirst && sessionDeltaExp > 0) {
      expPerHour = Number((sessionDeltaExp / hoursSinceFirst).toFixed(2));
    }

    const expToNextLevel = Number(Math.max(0, 100 - p.masterExp).toFixed(2));
    let etaNextLevelHours = null;
    if (expPerHour && expPerHour > 0) {
      etaNextLevelHours = Number((expToNextLevel / expPerHour).toFixed(1));
    }

    const remainingLevels = Math.max(0, config.targetLevel - p.score);
    const remainingExpPoints = Number((remainingLevels * 100).toFixed(2));

    const totalSpan = Math.max(1, config.targetLevel - config.startLevel);
    const raceProgressPct = Math.min(100, Math.max(0, Number((((p.score - config.startLevel) / totalSpan) * 100).toFixed(2))));

    let etaTargetHours = null;
    if (expPerHour && expPerHour > 0) {
      etaTargetHours = Number((remainingExpPoints / expPerHour).toFixed(1));
    }

    // Only mark stagnant if there have been at least 2 distinct webUpdateTime snapshots
    const distinctWebUpdates = new Set(snapshots.map(s => s.webUpdateTime)).size;
    const isStagnant = distinctWebUpdates >= 2 && lastDeltaExp <= 0.001 && p.totalLevel < config.targetLevel;

    return {
      ...p,
      raceRank,
      classRank: trueClassRank,
      isParty,
      isRival,
      lastDeltaExp,
      lastDeltaRank,
      sessionDeltaExp,
      expPerHour,
      expToNextLevel,
      etaNextLevelHours,
      remainingExpPoints,
      raceProgressPct,
      etaTargetHours,
      isStagnant,
      currentServer,
      currentMap,
      isInPvpServer
    };
  });

  // --- MULTI-PARTY (PARTY 1, RIVAL PARTY 2, PARTY 3, PARTY 4, PARTY 5): LUREO & BOL INTELLIGENCE ENGINE ---
  const partyKeys = config.party.map(n => n.toLowerCase());
  const rivalKeys = config.rivals.map(n => n.toLowerCase());
  const party3Keys = PARTY_3.map(n => n.toLowerCase());
  const party4Keys = PARTY_4.map(n => n.toLowerCase());
  const party5Keys = PARTY_5.map(n => n.toLowerCase());

  const party3Set = new Set(party3Keys);
  const party4Set = new Set(party4Keys);
  const party5Set = new Set(party5Keys);

  // 1. Current cut baselines (Lureo base speed without Bol for each of the 5 parties)
  const myPartyDeltas = enrichedPlayers.filter(p => p.isParty).map(p => p.lastDeltaExp);
  const rivalPartyDeltas = enrichedPlayers.filter(p => p.isRival).map(p => p.lastDeltaExp);
  const party3Deltas = enrichedPlayers.filter(p => party3Set.has(p.name.toLowerCase())).map(p => p.lastDeltaExp);
  const party4Deltas = enrichedPlayers.filter(p => party4Set.has(p.name.toLowerCase())).map(p => p.lastDeltaExp);
  const party5Deltas = enrichedPlayers.filter(p => party5Set.has(p.name.toLowerCase())).map(p => p.lastDeltaExp);

  const myPartyBaseDelta = computeGroupBaselineDelta(myPartyDeltas) || 0;
  const rivalPartyBaseDelta = computeGroupBaselineDelta(rivalPartyDeltas) || 0;
  const party3BaseDelta = computeGroupBaselineDelta(party3Deltas) || 0;
  const party4BaseDelta = computeGroupBaselineDelta(party4Deltas) || 0;
  const party5BaseDelta = computeGroupBaselineDelta(party5Deltas) || 0;

  let lureoAdvantagePct = null;
  if (myPartyBaseDelta > 0 && rivalPartyBaseDelta > 0) {
    lureoAdvantagePct = Number((((myPartyBaseDelta - rivalPartyBaseDelta) / rivalPartyBaseDelta) * 100).toFixed(1));
  }

  // 2. Historical Bol Counter across all recorded SINGLE-HOUR cuts (for all 5 parties)
  const bolHistoryCount = {};
  const bolHistoryLastTier = {};

  const groupsList = [
    { keys: partyKeys, name: 'Party 1' },
    { keys: rivalKeys, name: 'Party 2 (Rival)' },
    { keys: party3Keys, name: 'Party 3' },
    { keys: party4Keys, name: 'Party 4' },
    { keys: party5Keys, name: 'Party 5' }
  ];

  for (let i = 1; i < uniqueSnapshots.length; i++) {
    const gapH = getCutGapHours(uniqueSnapshots[i - 1], uniqueSnapshots[i]);
    if (gapH > 2.2) continue;

    const prevS = uniqueSnapshots[i - 1].players || {};
    const currS = uniqueSnapshots[i].players || {};

    for (const grp of groupsList) {
      const grpDeltas = grp.keys.map(k => (currS[k] && prevS[k]) ? Number(((currS[k].score - prevS[k].score) * 100).toFixed(2)) : 0);
      const grpBase = computeGroupBaselineDelta(grpDeltas);
      if (!grpBase) continue;

      for (const k of grp.keys) {
        if (currS[k] && prevS[k]) {
          const d = Number(((currS[k].score - prevS[k].score) * 100).toFixed(2));
          const bol = classifyBolFromRatio(d / grpBase, d, gapH, grpBase);
          if (bol) {
            bolHistoryCount[k] = (bolHistoryCount[k] || 0) + 1;
            bolHistoryLastTier[k] = bol.tier;
          }
        }
      }
    }
  }

  const latestCutGapHours = uniqueSnapshots.length >= 2
    ? getCutGapHours(uniqueSnapshots[uniqueSnapshots.length - 2], uniqueSnapshots[uniqueSnapshots.length - 1])
    : 1.0;

  // 3. Attach current-cut Bol status & historical Bol count to every enriched player using their own Party's baseline!
  enrichedPlayers.forEach(p => {
    const key = p.name.toLowerCase();
    p.isParty3 = party3Set.has(key);
    p.isParty4 = party4Set.has(key);
    p.isParty5 = party5Set.has(key);

    let groupBase = rivalPartyBaseDelta;
    if (p.isParty) {
      groupBase = myPartyBaseDelta;
      p.partyGroupLabel = 'Mi Party';
    } else if (p.isRival) {
      groupBase = rivalPartyBaseDelta;
      p.partyGroupLabel = 'Party Rival';
    } else if (p.isParty3) {
      groupBase = party3BaseDelta;
      p.partyGroupLabel = 'Party 3';
    } else if (p.isParty4) {
      groupBase = party4BaseDelta;
      p.partyGroupLabel = 'Party 4';
    } else if (p.isParty5) {
      groupBase = party5BaseDelta;
      p.partyGroupLabel = 'Party 5';
    } else {
      p.partyGroupLabel = null;
    }

    const ratio = groupBase > 0 ? (p.lastDeltaExp / groupBase) : 1;
    p.activeBol = classifyBolFromRatio(ratio, p.lastDeltaExp, latestCutGapHours, groupBase);
    p.bolRatio = groupBase > 0 ? Number(ratio.toFixed(2)) : 1.0;
    p.bolsUsedCount = bolHistoryCount[key] || 0;
    p.lastBolTier = bolHistoryLastTier[key] || null;
  });

  const partyMembers = config.party.map(name => {
    const found = enrichedPlayers.find(p => p.name.toLowerCase() === name.toLowerCase());
    const liveInfo = history.liveStatus && history.liveStatus.byChar
      ? history.liveStatus.byChar[name.toLowerCase()]
      : null;

    const baseObj = found || {
      name,
      className: 'Fuera del Top 100',
      category: '-',
      raceRank: '-',
      classRank: '-',
      level: 400,
      masterLevel: 0,
      totalLevel: 400,
      masterExp: 0,
      score: 400,
      isParty: true,
      notFound: true,
      bolsUsedCount: 0
    };
    return {
      ...baseObj,
      liveOnline: liveInfo ? liveInfo.online : null,
      liveServer: liveInfo ? liveInfo.server : null,
      liveCheckedAt: liveInfo ? liveInfo.checkedAt : null,
      liveVipHoursLeft: liveInfo ? liveInfo.vipHoursLeft : null
    };
  }).sort((a, b) => b.score - a.score);

  const competitors = enrichedPlayers.filter(p => !p.isParty && (p.raceRank <= 25 || p.isRival)).map(rival => {
    const partyAbove = partyMembers.filter(pm => pm.score > rival.score).sort((a, b) => a.score - b.score)[0];
    let overtakeEtaHours = null;
    let targetPartyMember = partyAbove ? partyAbove.name : null;

    if (partyAbove && rival.expPerHour && rival.expPerHour > (partyAbove.expPerHour || 0)) {
      const gapExp = (partyAbove.score - rival.score) * 100;
      const netSpeed = rival.expPerHour - (partyAbove.expPerHour || 0);
      if (netSpeed > 0) {
        overtakeEtaHours = Number((gapExp / netSpeed).toFixed(1));
      }
    }

    return {
      ...rival,
      targetPartyMember,
      overtakeEtaHours
    };
  });

  const rivalPartyMembers = competitors.filter(c => c.isRival);
  const party3Members = enrichedPlayers.filter(p => p.isParty3);
  const party4Members = enrichedPlayers.filter(p => p.isParty4);
  const party5Members = enrichedPlayers.filter(p => p.isParty5);

  const myPartyAvgDelta = myPartyDeltas.length > 0
    ? Number((myPartyDeltas.reduce((a, b) => a + b, 0) / myPartyDeltas.length).toFixed(2))
    : 0;
  const rivalPartyAvgDelta = rivalPartyDeltas.length > 0
    ? Number((rivalPartyDeltas.reduce((a, b) => a + b, 0) / rivalPartyDeltas.length).toFixed(2))
    : 0;

  const partyIntel = {
    myPartyBaseDelta,
    rivalPartyBaseDelta,
    party3BaseDelta,
    party4BaseDelta,
    party5BaseDelta,
    myPartyAvgDelta,
    rivalPartyAvgDelta,
    lureoAdvantagePct,
    activePartyBols: partyMembers.filter(p => p.activeBol).map(p => ({ name: p.name, ...p.activeBol })),
    activeRivalBols: rivalPartyMembers.filter(p => p.activeBol).map(p => ({ name: p.name, ...p.activeBol })),
    activeParty3Bols: party3Members.filter(p => p.activeBol).map(p => ({ name: p.name, ...p.activeBol })),
    activeParty4Bols: party4Members.filter(p => p.activeBol).map(p => ({ name: p.name, ...p.activeBol })),
    activeParty5Bols: party5Members.filter(p => p.activeBol).map(p => ({ name: p.name, ...p.activeBol })),
    party3Members: party3Members.map(p => ({
      name: p.name, raceRank: p.raceRank, totalLevel: p.totalLevel, masterExp: p.masterExp,
      lastDeltaExp: p.lastDeltaExp, activeBol: p.activeBol, bolsUsedCount: p.bolsUsedCount
    })),
    party4Members: party4Members.map(p => ({
      name: p.name, raceRank: p.raceRank, totalLevel: p.totalLevel, masterExp: p.masterExp,
      lastDeltaExp: p.lastDeltaExp, activeBol: p.activeBol, bolsUsedCount: p.bolsUsedCount
    })),
    party5Members: party5Members.map(p => ({
      name: p.name, raceRank: p.raceRank, totalLevel: p.totalLevel, masterExp: p.masterExp,
      lastDeltaExp: p.lastDeltaExp, activeBol: p.activeBol, bolsUsedCount: p.bolsUsedCount
    }))
  };

  const top5Competitors = competitors.slice(0, 5).map(p => p.name);
  const chartTargets = [...config.party, ...top5Competitors];

  const chartSeries = chartTargets.map(targetName => {
    const key = targetName.toLowerCase();
    const isParty = partySet.has(key);
    const points = uniqueSnapshots.map(snap => {
      const sp = snap.players ? snap.players[key] : null;
      return {
        timestamp: snap.timestamp,
        webUpdateTime: snap.webUpdateTime,
        score: sp ? sp.score : null,
        totalLevel: sp ? sp.totalLevel : null,
        masterExp: sp ? sp.masterExp : null,
        raceRank: sp ? sp.raceRank : null
      };
    }).filter(pt => pt.score !== null);

    return {
      name: targetName,
      isParty,
      points
    };
  });

  // Build Top 10 per Class Category map for the bottom Class Tabs section
  const classTop10 = {};
  for (const cat of CLASSES) {
    classTop10[cat] = enrichedPlayers
      .filter(p => p.category === cat)
      .sort((a, b) => a.classRank - b.classRank)
      .slice(0, TOP_PER_CLASS_LIMIT);
  }

  return {
    config: {
      targetLevel: config.targetLevel,
      startLevel: config.startLevel,
      party: config.party,
      rivals: config.rivals,
      notifyOnUpdate: config.notifyOnUpdate,
      notifyOnStagnant: config.notifyOnStagnant,
      notifyOnOvertake: config.notifyOnOvertake,
      notifyOnLevelUp: config.notifyOnLevelUp,
      hasDiscordWebhook: Boolean(config.discordWebhookUrl && config.discordWebhookUrl.startsWith('https://'))
    },
    meta: {
      lastFetchAt: history.lastFetchAt,
      lastWebUpdate: history.lastWebUpdate,
      lastFetchSource: history.lastFetchSource || 'seed',
      snapshotCount: uniqueSnapshots.length,
      totalTrackedPlayers: Math.min(TOP_LIMIT, enrichedPlayers.length),
      liveStatusCheckedAt: history.liveStatus ? history.liveStatus.checkedAt : null,
      locationsCutTime: history.rivalLocations ? history.rivalLocations.cutTime : null
    },
    partyIntel,
    partyMembers,
    competitors,
    leaderboard: enrichedPlayers.slice(0, TOP_LIMIT),
    classTop10,
    chartSeries
  };
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Pin');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // Discord HTTP Interactions Endpoint (Slash Command /razas + Pagination Buttons + Class Select Menu)
  if (urlObj.pathname === '/api/discord/interactions' && req.method === 'POST') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const rawBody = Buffer.concat(chunks);
        const signature = req.headers['x-signature-ed25519'];
        const timestamp = req.headers['x-signature-timestamp'];

        if (!verifyDiscordSignature(rawBody, signature, timestamp)) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          return res.end('Invalid request signature');
        }

        const interaction = JSON.parse(rawBody.toString('utf8'));

        // Type 1: Discord Endpoint Verification PING
        if (interaction.type === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ type: 1 }));
        }

        // Type 2: Application Command (/razas)
        if (interaction.type === 2) {
          const optClass = interaction.data && interaction.data.options && interaction.data.options[0]
            ? interaction.data.options[0].value
            : 0;
          const msgData = buildInteractiveClassRankingMessage(optClass);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
            data: msgData
          }));
        }

        // Type 3: Message Component (Buttons ◀️ ▶️ 🔄 or Select Menu)
        if (interaction.type === 3) {
          const customId = (interaction.data && interaction.data.custom_id) || '';
          let targetIdx = 0;

          if (customId.startsWith('class_page_')) {
            targetIdx = parseInt(customId.replace('class_page_', ''), 10) || 0;
          } else if (customId.startsWith('class_refresh_')) {
            targetIdx = parseInt(customId.replace('class_refresh_', ''), 10) || 0;
          } else if (customId === 'class_select_menu') {
            const selectedVal = interaction.data.values && interaction.data.values[0];
            targetIdx = parseInt(selectedVal, 10) || 0;
          }

          const msgData = buildInteractiveClassRankingMessage(targetIdx);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            type: 7, // UPDATE_MESSAGE (edits the same table in-place!)
            data: msgData
          }));
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ type: 1 }));
      } catch (e) {
        console.error('Discord interaction handler error:', e);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (urlObj.pathname === '/api/health' && req.method === 'GET') {
    const history = loadHistory();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      lastFetchAt: history.lastFetchAt,
      lastWebUpdate: history.lastWebUpdate,
      lastFetchSource: history.lastFetchSource || 'seed',
      trackedPlayers: (history.latestPlayers || []).length,
      snapshots: (history.snapshots || []).length
    }));
  }

  if (urlObj.pathname === '/api/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (urlObj.pathname === '/api/state' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(buildDashboardData()));
  }

  if (urlObj.pathname === '/api/history-backup' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(loadHistory()));
  }

  if (urlObj.pathname === '/api/refresh' && req.method === 'POST') {
    const force = urlObj.searchParams.get('force') === 'true';
    const result = await scrapeAllRankings(force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ result, state: buildDashboardData() }));
  }

  // Cloud Ingest Endpoint: allows residential IP or browser client-assisted relay to push verified Top 100 or raw HTML
  if (urlObj.pathname === '/api/ingest' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const incoming = JSON.parse(body);

        // Mode A: Browser-relayed raw HTML pages map { elf: "<html>...", wizard: "<html>..." }
        if (incoming.classHtmlMap && typeof incoming.classHtmlMap === 'object') {
          const playerMap = new Map();
          const fetchedCategories = new Set();
          let detectedWebUpdate = null;
          for (const [cat, html] of Object.entries(incoming.classHtmlMap)) {
            if (typeof html === 'string' && html.includes('rankings-table')) {
              const parsed = parseClassHtml(html, cat);
              if (parsed.webUpdateTime && !detectedWebUpdate) {
                detectedWebUpdate = parsed.webUpdateTime;
              }
              if (parsed.players.length > 0) {
                fetchedCategories.add(cat);
                for (const p of parsed.players) {
                  playerMap.set(p.name.toLowerCase(), p);
                }
              }
            }
          }
          const allPlayers = Array.from(playerMap.values());
          if (allPlayers.length < 10) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Insufficient valid players in relayed HTML' }));
          }
          allPlayers.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (b.gReset !== a.gReset) return b.gReset - a.gReset;
            return b.reset - a.reset;
          });
          const outcome = await processNewTop100(allPlayers, detectedWebUpdate, 'browser-relay', true, fetchedCategories);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: true, outcome, state: buildDashboardData() }));
        }

        // Mode B: Pre-parsed players array
        if (!Array.isArray(incoming.players) || incoming.players.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Empty players array rejected' }));
        }

        const ingestedCats = new Set(incoming.players.map(p => p.category).filter(Boolean));
        const outcome = await processNewTop100(
          incoming.players,
          incoming.webUpdateTime || null,
          'remote-ingest',
          true,
          ingestedCats.size > 0 ? ingestedCats : null
        );

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, outcome, state: buildDashboardData() }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  if (urlObj.pathname === '/api/live-status' && req.method === 'GET') {
    const history = loadHistory();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(history.liveStatus || { checkedAt: null, liveMessageId: null, byChar: {} }));
  }

  if (urlObj.pathname === '/api/live-status' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const incoming = JSON.parse(body);
        const pin = incoming.adminPin || req.headers['x-admin-pin'] || '';
        if (ADMIN_PIN && String(pin) !== String(ADMIN_PIN)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Invalid PIN' }));
        }
        const history = loadHistory();
        const byChar = {};
        for (const s of (incoming.statuses || [])) {
          if (s.character) {
            byChar[s.character.toLowerCase()] = {
              character: s.character,
              online: s.online,
              statusText: s.statusText,
              server: s.server,
              vipText: s.vipText,
              vipHoursLeft: s.vipHoursLeft,
              checkedAt: s.checkedAt || incoming.checkedAt
            };
          }
        }
        history.liveStatus = {
          checkedAt: incoming.checkedAt || new Date().toISOString(),
          nodeId: incoming.nodeId || 'unknown',
          liveMessageId: incoming.liveMessageId || (history.liveStatus && history.liveStatus.liveMessageId) || null,
          byChar
        };
        saveHistory(history);
        const state = buildDashboardData();
        broadcastSSE('update', { state });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, liveMessageId: history.liveStatus.liveMessageId }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  if (urlObj.pathname === '/api/rival-locations' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const incoming = JSON.parse(body);
        const pin = incoming.adminPin || req.headers['x-admin-pin'] || '';
        if (ADMIN_PIN && String(pin) !== String(ADMIN_PIN)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Invalid PIN' }));
        }
        const history = loadHistory();
        const byChar = {};
        for (const loc of (incoming.locations || [])) {
          if (loc.name) {
            byChar[loc.name.toLowerCase()] = {
              name: loc.name,
              server: loc.server,
              map: loc.map,
              partyGroup: loc.partyGroup || null,
              isPvp: Boolean(loc.isPvp)
            };
          }
        }
        history.rivalLocations = {
          cutTime: incoming.cutTime || null,
          checkedAt: new Date().toISOString(),
          byChar
        };
        saveHistory(history);
        const state = buildDashboardData();
        broadcastSSE('update', { state });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  if (urlObj.pathname === '/api/config' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const incoming = JSON.parse(body);
        const current = loadConfig();
        const updated = {
          ...current,
          rivals: Array.isArray(incoming.rivals) ? incoming.rivals.map(s => s.trim()).filter(Boolean) : current.rivals,
          party: FIXED_PARTY,
          targetLevel: FIXED_TARGET_LEVEL,
          startLevel: FIXED_START_LEVEL
        };
        saveConfig(updated);
        const state = buildDashboardData();
        broadcastSSE('update', { state });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, state }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  if (urlObj.pathname === '/api/discord-test' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const now = Date.now();
        if (now - lastDiscordTestAt < 15000) {
          const waitSec = Math.ceil((15000 - (now - lastDiscordTestAt)) / 1000);
          res.writeHead(429, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, reason: `Espera ${waitSec}s antes de enviar otro reporte a Discord.` }));
        }

        const config = loadConfig();
        const webhookUrl = config.discordWebhookUrl;
        const dash = buildDashboardData();

        lastDiscordTestAt = now;
        const result = await sendFullTacticalDiscordReport(webhookUrl, dash, config, []);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: e.message }));
      }
    });
    return;
  }

  let filePath = path.join(__dirname, 'public', urlObj.pathname === '/' ? 'index.html' : urlObj.pathname);
  if (!filePath.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.svg': 'image/svg+xml'
    };
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
    res.end(content);
  });
});

server.listen(PORT, async () => {
  console.log(`====================================================`);
  console.log(`🚀 MU RACE COMMAND CENTER v2.5 (TOP 100) EN PUERTO: ${PORT}`);
  console.log(`====================================================`);

  const hist = loadHistory();
  console.log(`📦 Top 100 inicial en caché: ${(hist.latestPlayers || []).length} PJs (Corte: ${hist.lastWebUpdate || 'N/A'})`);

  const res = await scrapeAllRankings(false);
  console.log(`✅ Sincronización: status=${res.status} | PJs=${res.totalPlayers} | Corte=${res.webUpdateTime || hist.lastWebUpdate}`);

  setInterval(async () => {
    await scrapeAllRankings(false);
  }, 2 * 60 * 1000);
});
