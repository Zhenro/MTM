const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// Load local .env file if present (Zero-dependency dotenv loader)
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

const DEFAULT_CONFIG = {
  targetLevel: Number(process.env.TARGET_LEVEL) || 1800,
  startLevel: Number(process.env.START_LEVEL) || 1750,
  party: process.env.PARTY_MEMBERS
    ? process.env.PARTY_MEMBERS.split(',').map(s => s.trim()).filter(Boolean)
    : ['aikoMe', 'AlcheFirex', 'LegnarDL', 'RuneLayz', 'Lockwood'],
  rivals: process.env.RIVAL_MEMBERS
    ? process.env.RIVAL_MEMBERS.split(',').map(s => s.trim()).filter(Boolean)
    : ['YABUSA', 'Naranja02', 'SMILLERS', 'MAYLEN', 'MiaElf', 'Th4natos'],
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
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
  const merged = {
    ...DEFAULT_CONFIG,
    ...fileCfg,
    discordWebhookUrl: fileCfg.discordWebhookUrl || process.env.DISCORD_WEBHOOK_URL || DEFAULT_CONFIG.discordWebhookUrl
  };
  return merged;
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

function loadHistory() {
  if (!fs.existsSync(HISTORY_FILE)) {
    const empty = { snapshots: [], latestPlayers: [], lastFetchAt: null, lastWebUpdate: null };
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(empty, null, 2));
    return empty;
  }
  try {
    return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  } catch (e) {
    return { snapshots: [], latestPlayers: [], lastFetchAt: null, lastWebUpdate: null };
  }
}

function saveHistory(hist) {
  if (hist.snapshots.length > 500) {
    hist.snapshots = hist.snapshots.slice(-500);
  }
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(hist, null, 2));
}

// Connected SSE clients for instant real-time browser push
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

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MuRaceTracker/2.0',
        'Accept': 'text/html,application/xhtml+xml'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchUrl(res.headers.location).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('Request timeout'));
    });
  });
}

function parsePartyMatching(html) {
  const matches = [];
  const marqueeMatch = html.match(/<marquee[^>]*class="party-matching-text"[^>]*>([\s\S]*?)<\/marquee>/i);
  if (!marqueeMatch) return matches;

  const content = marqueeMatch[1];
  const itemRegex = /Channel\s*(\d+):\s*<img[^>]*>\s*([^<|-]+?)\s*-\s*([^<|]+?)(?:&nbsp;|\||$)/gi;
  let m;
  while ((m = itemRegex.exec(content)) !== null) {
    matches.push({
      channel: parseInt(m[1], 10),
      player: m[2].trim(),
      note: m[3].replace(/&nbsp;/g, '').trim()
    });
  }
  return matches;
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

  return { players, webUpdateTime };
}

async function sendDiscordWebhook(webhookUrl, payload) {
  if (!webhookUrl || !webhookUrl.startsWith('https://')) {
    return { ok: false, reason: 'No valid Discord Webhook URL configured' };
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
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      }, (res) => {
        let resp = '';
        res.on('data', d => resp += d);
        res.on('end', () => resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          resp
        }));
      });
      req.on('error', (err) => resolve({ ok: false, reason: err.message }));
      req.write(body);
      req.end();
    } catch (err) {
      resolve({ ok: false, reason: err.message });
    }
  });
}

let isScraping = false;
let lastDiscordTestAt = 0;

async function scrapeAllRankings(forceFull = false) {
  if (isScraping) return { status: 'busy' };
  isScraping = true;

  try {
    const config = loadConfig();
    const history = loadHistory();

    // SMART POLLING STEP 1: Probe a single class first ('elf') to check if the web timestamp changed
    const probeCategory = 'elf';
    const probeHtml = await fetchUrl(`https://webx.muthematrix.com/rankings/characters/class/${probeCategory}/`);
    const probeParsed = parseClassHtml(probeHtml, probeCategory);
    const partyMatching = parsePartyMatching(probeHtml);
    const detectedWebUpdate = probeParsed.webUpdateTime;

    const webUpdateChanged = detectedWebUpdate && detectedWebUpdate !== history.lastWebUpdate;
    const hasExistingData = Array.isArray(history.latestPlayers) && history.latestPlayers.length > 0;

    // If web update timestamp hasn't changed and we weren't forced, skip the other 15 requests!
    if (!forceFull && !webUpdateChanged && hasExistingData) {
      history.lastFetchAt = new Date().toISOString();
      history.partyMatching = partyMatching;
      saveHistory(history);
      isScraping = false;
      return {
        status: 'cached',
        recordedSnapshot: false,
        webUpdateTime: history.lastWebUpdate,
        totalPlayers: history.latestPlayers.length,
        alerts: []
      };
    }

    // SMART POLLING STEP 2: Timestamp changed (or forced)! Fetch the remaining 15 classes in polite batches
    const playerMap = new Map();
    for (const p of probeParsed.players) {
      playerMap.set(p.name.toLowerCase(), p);
    }

    const remainingClasses = CLASSES.filter(c => c !== probeCategory);
    for (let i = 0; i < remainingClasses.length; i += 4) {
      const batch = remainingClasses.slice(i, i + 4);
      const results = await Promise.all(
        batch.map(async (cat) => {
          try {
            const html = await fetchUrl(`https://webx.muthematrix.com/rankings/characters/class/${cat}/`);
            return parseClassHtml(html, cat);
          } catch (err) {
            console.error(`Error fetching class ${cat}:`, err.message);
            return { players: [], webUpdateTime: null };
          }
        })
      );

      for (const res of results) {
        for (const p of res.players) {
          playerMap.set(p.name.toLowerCase(), p);
        }
      }
    }

    const allPlayers = Array.from(playerMap.values());
    allPlayers.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.gReset !== a.gReset) return b.gReset - a.gReset;
      return b.reset - a.reset;
    });

    allPlayers.forEach((p, idx) => {
      p.raceRank = idx + 1;
    });

    const nowIso = new Date().toISOString();
    const isFirstSnapshot = history.snapshots.length === 0;
    const prevSnapshot = history.snapshots.length > 0 ? history.snapshots[history.snapshots.length - 1] : null;

    let trackedDataChanged = false;
    if (prevSnapshot) {
      for (const p of allPlayers) {
        const prevP = prevSnapshot.players[p.name.toLowerCase()];
        if (prevP && prevP.score !== p.score) {
          trackedDataChanged = true;
          break;
        }
      }
    }

    const shouldRecordSnapshot = isFirstSnapshot || webUpdateChanged || trackedDataChanged || forceFull;
    const alerts = [];
    const stagnantNames = [];

    if (shouldRecordSnapshot && allPlayers.length > 0) {
      const partySet = new Set(config.party.map(n => n.toLowerCase()));
      const rivalSet = new Set(config.rivals.map(n => n.toLowerCase()));

      const compactPlayers = {};
      allPlayers.forEach((p, idx) => {
        const key = p.name.toLowerCase();
        if (idx < 100 || partySet.has(key) || rivalSet.has(key)) {
          compactPlayers[key] = {
            name: p.name,
            totalLevel: p.totalLevel,
            masterLevel: p.masterLevel,
            masterExp: p.masterExp,
            score: p.score,
            raceRank: p.raceRank
          };
        }
      });

      // Only trigger automated Discord notifications when the web cut or scores actually changed
      if (prevSnapshot && (webUpdateChanged || trackedDataChanged)) {
        const partyLines = [];
        const stagnantMembers = [];
        const levelUpMembers = [];

        for (const memberName of config.party) {
          const key = memberName.toLowerCase();
          const curr = compactPlayers[key];
          const prev = prevSnapshot.players[key];
          if (!curr) continue;

          if (prev) {
            const diffScore = Number((curr.score - prev.score).toFixed(4));
            const diffExpPoints = Number((diffScore * 100).toFixed(2));
            const rankDiff = prev.raceRank - curr.raceRank;

            if (curr.totalLevel > prev.totalLevel) {
              levelUpMembers.push(`🎉 **${curr.name}** subió a **Nivel ${curr.totalLevel}** (${curr.masterExp.toFixed(2)}%)!`);
            }

            if (diffExpPoints <= 0.001 && curr.totalLevel < config.targetLevel) {
              stagnantNames.push(curr.name);
              stagnantMembers.push(`⚠️ **${curr.name}** ganó \`0.00%\` en este corte (Lvl ${curr.totalLevel} - ${curr.masterExp.toFixed(2)}%). ¡Verificar posible DC/muerte!`);
            }

            const sign = diffExpPoints > 0 ? `+${diffExpPoints.toFixed(2)}%` : `${diffExpPoints.toFixed(2)}%`;
            const rankBadge = rankDiff > 0 ? `(🔼+${rankDiff})` : rankDiff < 0 ? `(🔽${rankDiff})` : `(=)`;
            partyLines.push(`• **#${curr.raceRank} ${curr.name}**: Lvl **${curr.totalLevel}** (${curr.masterExp.toFixed(2)}%) — \`${sign}\` ${rankBadge}`);
          } else {
            partyLines.push(`• **#${curr.raceRank} ${curr.name}**: Lvl **${curr.totalLevel}** (${curr.masterExp.toFixed(2)}%)`);
          }
        }

        const overtakeAlerts = [];
        for (const p of allPlayers.slice(0, 30)) {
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

        if (config.discordWebhookUrl && (config.notifyOnUpdate || alerts.length > 0)) {
          await sendDiscordWebhook(config.discordWebhookUrl, {
            username: 'MU Race Command Center',
            embeds: [
              {
                title: `⚔️ Nuevo Corte Mu The Matrix — Carrera Lvl ${config.targetLevel} (${detectedWebUpdate || 'En Vivo'})`,
                color: alerts.length > 0 ? 0xf59e0b : 0x10b981,
                description: partyLines.join('\n') || 'Sin datos de la party.',
                fields: alerts.length > 0 ? [
                  {
                    name: '🔔 Alertas Tácticas de Party',
                    value: alerts.slice(0, 10).join('\n')
                  }
                ] : [],
                footer: {
                  text: `Mu Race Command Center • Meta: Nivel ${config.targetLevel}`
                },
                timestamp: nowIso
              }
            ]
          });
        }
      }

      // Avoid recording duplicate snapshots if forceFull was clicked without webUpdateChanged
      const shouldAppendSnap = isFirstSnapshot || webUpdateChanged || trackedDataChanged;
      if (shouldAppendSnap) {
        history.snapshots.push({
          timestamp: nowIso,
          webUpdateTime: detectedWebUpdate || nowIso,
          players: compactPlayers
        });
      }
    }

    history.latestPlayers = allPlayers;
    history.partyMatching = partyMatching;
    history.lastFetchAt = nowIso;
    if (detectedWebUpdate) {
      history.lastWebUpdate = detectedWebUpdate;
    }

    saveHistory(history);

    // Broadcast live update to all connected browsers via SSE
    const dashboardState = buildDashboardData();
    broadcastSSE('update', {
      webUpdateChanged,
      stagnantNames,
      alerts,
      state: dashboardState
    });

    isScraping = false;
    return {
      status: 'ok',
      recordedSnapshot: shouldRecordSnapshot,
      webUpdateTime: detectedWebUpdate,
      totalPlayers: allPlayers.length,
      alerts
    };
  } catch (err) {
    isScraping = false;
    console.error('Scrape error:', err);
    return { status: 'error', error: err.message };
  }
}

function buildDashboardData() {
  const config = loadConfig();
  const history = loadHistory();
  const partySet = new Set(config.party.map(n => n.toLowerCase()));
  const rivalSet = new Set(config.rivals.map(n => n.toLowerCase()));

  const snapshots = history.snapshots || [];
  const prevSnap = snapshots.length >= 2 ? snapshots[snapshots.length - 2] : (snapshots[0] || null);
  const firstSnap = snapshots.length >= 1 ? snapshots[0] : null;
  const latestSnap = snapshots.length >= 1 ? snapshots[snapshots.length - 1] : null;

  const hoursSinceFirst = (firstSnap && latestSnap && latestSnap.timestamp !== firstSnap.timestamp)
    ? Math.max(0.05, (new Date(latestSnap.timestamp) - new Date(firstSnap.timestamp)) / 3600000)
    : null;

  const hoursSincePrev = (prevSnap && latestSnap && latestSnap.timestamp !== prevSnap.timestamp)
    ? Math.max(0.05, (new Date(latestSnap.timestamp) - new Date(prevSnap.timestamp)) / 3600000)
    : null;

  const enrichedPlayers = (history.latestPlayers || []).map(p => {
    const key = p.name.toLowerCase();
    const isParty = partySet.has(key);
    const isRival = rivalSet.has(key);

    const prevData = prevSnap && prevSnap.players ? prevSnap.players[key] : null;
    const firstData = firstSnap && firstSnap.players ? firstSnap.players[key] : null;

    const lastDeltaExp = prevData ? Number(((p.score - prevData.score) * 100).toFixed(2)) : 0;
    const lastDeltaRank = prevData ? (prevData.raceRank - p.raceRank) : 0;
    const sessionDeltaExp = firstData ? Number(((p.score - firstData.score) * 100).toFixed(2)) : 0;

    let expPerHour = null;
    if (hoursSincePrev && lastDeltaExp > 0) {
      expPerHour = Number((lastDeltaExp / hoursSincePrev).toFixed(2));
    } else if (hoursSinceFirst && sessionDeltaExp > 0) {
      expPerHour = Number((sessionDeltaExp / hoursSinceFirst).toFixed(2));
    }

    // Next level EXP needed (100 - current masterExp)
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

    const isStagnant = snapshots.length >= 2 && lastDeltaExp <= 0.001 && p.totalLevel < config.targetLevel;

    return {
      ...p,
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
      isStagnant
    };
  });

  const partyMembers = config.party.map(name => {
    const found = enrichedPlayers.find(p => p.name.toLowerCase() === name.toLowerCase());
    return found || {
      name,
      className: 'Fuera del Top 50 de su Clase',
      category: '-',
      raceRank: '-',
      classRank: '-',
      level: 400,
      masterLevel: 0,
      totalLevel: 400,
      masterExp: 0,
      score: 400,
      isParty: true,
      notFound: true
    };
  }).sort((a, b) => b.score - a.score);

  const competitors = enrichedPlayers.filter(p => !p.isParty && (p.raceRank <= 25 || p.isRival)).map(rival => {
    // Calculate overtake threat against the party member immediately above this rival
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

  const top5Competitors = competitors.slice(0, 5).map(p => p.name);
  const chartTargets = [...config.party, ...top5Competitors];

  const chartSeries = chartTargets.map(targetName => {
    const key = targetName.toLowerCase();
    const isParty = partySet.has(key);
    const points = snapshots.map(snap => {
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

  // Never leak full Discord Webhook token to the public frontend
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
      snapshotCount: snapshots.length,
      totalTrackedPlayers: enrichedPlayers.length,
      partyMatching: (history.partyMatching || []).slice(0, 12)
    },
    partyMembers,
    competitors,
    leaderboard: enrichedPlayers.slice(0, 100),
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

  // Render Keep-Alive & Healthcheck endpoint
  if (urlObj.pathname === '/api/health' && req.method === 'GET') {
    const history = loadHistory();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      lastFetchAt: history.lastFetchAt,
      lastWebUpdate: history.lastWebUpdate,
      snapshots: (history.snapshots || []).length
    }));
  }

  // Server-Sent Events (SSE) real-time push stream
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

  if (urlObj.pathname === '/api/refresh' && req.method === 'POST') {
    const force = urlObj.searchParams.get('force') === 'true';
    const result = await scrapeAllRankings(force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ result, state: buildDashboardData() }));
  }

  if (urlObj.pathname === '/api/config' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const incoming = JSON.parse(body);
        const pin = incoming.adminPin || req.headers['x-admin-pin'] || '';
        if (ADMIN_PIN && String(pin) !== String(ADMIN_PIN)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'PIN de Party incorrecto (Por defecto: 1800)' }));
        }

        const current = loadConfig();
        const updated = {
          ...current,
          party: Array.isArray(incoming.party) ? incoming.party.map(s => s.trim()).filter(Boolean) : current.party,
          rivals: Array.isArray(incoming.rivals) ? incoming.rivals.map(s => s.trim()).filter(Boolean) : current.rivals,
          targetLevel: Number(incoming.targetLevel) || current.targetLevel,
          startLevel: Number(incoming.startLevel) || current.startLevel,
          notifyOnUpdate: incoming.notifyOnUpdate !== undefined ? Boolean(incoming.notifyOnUpdate) : current.notifyOnUpdate,
          notifyOnStagnant: incoming.notifyOnStagnant !== undefined ? Boolean(incoming.notifyOnStagnant) : current.notifyOnStagnant,
          notifyOnOvertake: incoming.notifyOnOvertake !== undefined ? Boolean(incoming.notifyOnOvertake) : current.notifyOnOvertake,
          discordWebhookUrl: incoming.discordWebhookUrl && incoming.discordWebhookUrl.startsWith('https://')
            ? incoming.discordWebhookUrl.trim()
            : current.discordWebhookUrl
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

        const avgScore = dash.partyMembers.reduce((acc, m) => acc + (m.score || 0), 0) / Math.max(1, dash.partyMembers.length);
        const avgLvl = Math.floor(avgScore);
        const avgExp = ((avgScore - avgLvl) * 100).toFixed(2);

        const partyLines = dash.partyMembers.map(p => {
          const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : '';
          const missing = (100 - (p.masterExp || 0)).toFixed(2);
          return `• **#${p.raceRank} ${p.name}** (${p.className}) — Lvl **${p.totalLevel}** | Exp: **${(p.masterExp || 0).toFixed(2)}%** ${delta} *(Falta \`${missing}%\` p/ ${p.totalLevel + 1})*`;
        });

        const topRivals = dash.competitors.slice(0, 5).map(p =>
          `• **#${p.raceRank} ${p.name}** (${p.className}) — Lvl **${p.totalLevel}** | Exp: **${p.masterExp.toFixed(2)}%**`
        );

        lastDiscordTestAt = now;
        const result = await sendDiscordWebhook(webhookUrl, {
          username: 'MU Race Command Center',
          embeds: [
            {
              title: `🔥 Reporte Táctico de Carrera — Rumbo a Nivel ${config.targetLevel}`,
              color: 0x10b981,
              description: `Corte Oficial Web: **\`${dash.meta.lastWebUpdate || 'En Vivo'}\`** • Promedio Party: **Lvl ${avgLvl} (${avgExp}%)**`,
              fields: [
                {
                  name: '🛡️ Mi Party (Top 9 Servidor)',
                  value: partyLines.join('\n') || 'Sin datos'
                },
                {
                  name: '⚔️ Rivales Directos Cercanos',
                  value: topRivals.join('\n') || 'Sin datos'
                }
              ],
              footer: {
                text: 'Mu Race Command Center • Monitoreo Activo 24/7'
              },
              timestamp: new Date().toISOString()
            }
          ]
        });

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
  console.log(`🚀 MU RACE COMMAND CENTER v2.0 ACTIVO EN PUERTO: ${PORT}`);
  console.log(`====================================================`);

  const hist = loadHistory();
  const needFullScrape = !hist.latestPlayers || hist.latestPlayers.length === 0;
  console.log('⏳ Sincronizando rankings de Mu The Matrix...');
  const res = await scrapeAllRankings(needFullScrape);
  console.log(`✅ Estado inicial listo: ${res.totalPlayers || (hist.latestPlayers && hist.latestPlayers.length) || 0} PJs (Corte web: ${res.webUpdateTime || hist.lastWebUpdate || 'N/A'})`);

  // Smart Polling every 2 minutes (1 lightweight probe request; 16 requests only when timestamp changes)
  setInterval(async () => {
    await scrapeAllRankings(false);
  }, 2 * 60 * 1000);
});
