const fs = require('fs');
const path = require('path');
const os = require('os');

const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || ''; // Optional: leave empty for 100% Autonomous Local Mode (Zero Render dependency!)
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const DEFAULT_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8');
const LOCAL_HISTORY_FILE = path.join(__dirname, '..', 'data', 'history.json');
const PVP_STATE_FILE = path.join(__dirname, '..', 'data', 'pvp-radar-state.json');

let lastSentDiscordCut = null;
let firstSeenNewCutValue = null;
let firstSeenNewCutAt = 0;
let isCycleRunning = false;

function log(msg) {
  const ts = new Date().toLocaleTimeString('es-CO', { hour12: false });
  console.log(`[${ts}] ${msg}`);
}

const FIXED_PARTY = ['aikoMe', 'AlcheFirex', 'LegnarDL', 'RuneLayz', 'Lockwood'];
const PARTY_RIVAL = ['YABUSA', 'Naranja02', 'MAYLEN', 'Antimather', 'SMILLERS'];
const PARTY_3 = ['Th4natos', 'BICHOTAx', 'GALACTUS', 'MiaElf', 'Uzumaki'];
const PARTY_4 = ['Emito', 'DrHouse', 'Araqiel', 'ShukaKu', 'heydeNz'];
const PARTY_5 = ['SeitanMoon', 'VanessaLEM', 'xXCaRLoXx', 'NECROSIS', 'DmMakenso'];

const PVP_SERVERS = new Set(['MTM-1', 'MTM-2', 'MTM-3']);
const WATCHED_PVP_PARTIES = [
  { group: '⚔️ Party Rival', members: PARTY_RIVAL },
  { group: '🎯 Party 3', members: PARTY_3 },
  { group: '🎯 Party 4', members: PARTY_4 },
  { group: '🎯 Party 5', members: PARTY_5 }
];

const CLASSES = [
  'elf', 'alchemist', 'lord', 'rune', 'gladiator', 'crusader', 'knight',
  'lancer', 'fighter', 'summoner', 'illusion', 'crusher', 'lwizard',
  'wizard', 'lemuria', 'slayer'
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// --- LOCAL HISTORY HELPERS (100% AUTONOMOUS, NO RENDER REQUIRED) ---
function loadLocalHistory() {
  if (!fs.existsSync(LOCAL_HISTORY_FILE)) {
    return { snapshots: [], latestPlayers: [], lastWebUpdate: null, lastDiscordNotifiedCut: null };
  }
  try {
    return JSON.parse(fs.readFileSync(LOCAL_HISTORY_FILE, 'utf8'));
  } catch (e) {
    return { snapshots: [], latestPlayers: [], lastWebUpdate: null, lastDiscordNotifiedCut: null };
  }
}

function saveLocalHistory(hist) {
  if (hist.snapshots && hist.snapshots.length > 300) {
    hist.snapshots = hist.snapshots.slice(-300);
  }
  fs.writeFileSync(LOCAL_HISTORY_FILE, JSON.stringify(hist, null, 2));
}

function loadPvpRadarState() {
  if (!fs.existsSync(PVP_STATE_FILE)) return { lastCut: null, prevServers: {} };
  try {
    return JSON.parse(fs.readFileSync(PVP_STATE_FILE, 'utf8'));
  } catch (e) {
    return { lastCut: null, prevServers: {} };
  }
}

function savePvpRadarState(st) {
  fs.writeFileSync(PVP_STATE_FILE, JSON.stringify(st, null, 2));
}

function parseWebCutDate(webUpdateTimeStr, fallbackIso) {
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

// --- IMPROVED ROBUST BASELINE & BOL CLASSIFIER ---
// Uses MEDIAN of active party members instead of bottom-2 average, so 1 member who died/DC'd or
// took a brief pause (e.g. +0.76% vs four members at +0.89-0.90%) NEVER drags the baseline down
// and NEVER causes false BOL 50% tags on the other 3-4 unboosted members!
function computeGroupBaselineDelta(deltas) {
  const positive = deltas.filter(d => typeof d === 'number' && d > 0.10).sort((a, b) => a - b);
  if (positive.length === 0) return null;
  const mid = Math.floor(positive.length / 2);
  if (positive.length % 2 === 1) {
    return Number(positive[mid].toFixed(2));
  }
  return Number(((positive[mid - 1] + positive[mid]) / 2).toFixed(2));
}

// Requires BOTH a clear relative jump (>= +14% over party median) AND a meaningful absolute
// margin (>= +0.12% EXP above party median) to absorb natural killer/last-hit EXP variance.
function classifyBolFromDelta(deltaExp, baseDelta, gapHours = 1.0) {
  if (!deltaExp || !baseDelta || deltaExp <= 0.15 || deltaExp > 12.0 || gapHours > 2.2) {
    return null;
  }
  const absExcess = deltaExp - baseDelta;
  const ratio = deltaExp / baseDelta;

  // Dead-band margin against last-hit / killer EXP fluctuations (+0.01% to +0.11%)
  if (absExcess < 0.12 || ratio < 1.14) {
    return null;
  }

  const boostPct = Math.round((ratio - 1) * 100);
  if (ratio >= 1.38) {
    return { tier: '200%', label: `⚡ BOL 200% (+${boostPct}%)`, boostPct, ratio: Number(ratio.toFixed(2)) };
  }
  if (ratio >= 1.21) {
    return { tier: '100%', label: `🔥 BOL 100% (+${boostPct}%)`, boostPct, ratio: Number(ratio.toFixed(2)) };
  }
  return { tier: '50%', label: `🧪 BOL 50% (+${boostPct}%)`, boostPct, ratio: Number(ratio.toFixed(2)) };
}

function parseClassHtml(html, category) {
  const players = [];
  let webUpdateTime = null;
  const updateMatch = html.match(/Ultima Actualizacion\s*@\s*([^<]+)/i);
  if (updateMatch) webUpdateTime = updateMatch[1].trim();
  const generalSection = html.split('id="monthly"')[0] || html;
  const rowRegex = /<tr><td[^>]*>(\d+)<div[\s\S]*?<a href="([^"]+)">([^<]+)<\/a><\/td>\s*<td[^>]*>([^<]+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>(\d+)<\/td>\s*<td[^>]*>([\d.]+)%<\/td>[\s\S]*?title="([^"]*)"/gi;
  let match;
  while ((match = rowRegex.exec(generalSection)) !== null) {
    const level = parseInt(match[5], 10);
    const masterLevel = parseInt(match[6], 10);
    const masterExp = parseFloat(match[9]);
    const totalLevel = level + masterLevel;
    const score = Number((totalLevel + (masterExp / 100)).toFixed(4));
    players.push({
      name: match[3].trim(),
      className: match[4].trim(),
      category,
      classRank: parseInt(match[1], 10),
      level,
      masterLevel,
      totalLevel,
      masterExp,
      score,
      reset: parseInt(match[7], 10),
      gReset: parseInt(match[8], 10),
      country: match[10].trim(),
      profileUrl: match[2].trim()
    });
  }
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

// --- BUILD LOCAL ANALYTICS (Works 100% locally even with Render offline/suspended!) ---
function computeLocalDashboardState(topPlayers, prevSnap, currCutTime) {
  const partySet = new Set(FIXED_PARTY.map(n => n.toLowerCase()));
  const rivalSet = new Set(PARTY_RIVAL.map(n => n.toLowerCase()));
  const p3Set = new Set(PARTY_3.map(n => n.toLowerCase()));
  const p4Set = new Set(PARTY_4.map(n => n.toLowerCase()));
  const p5Set = new Set(PARTY_5.map(n => n.toLowerCase()));

  const gapHours = prevSnap
    ? getCutGapHours(prevSnap, { webUpdateTime: currCutTime, timestamp: new Date().toISOString() })
    : 1.0;

  const enriched = topPlayers.map((p, idx) => {
    const k = p.name.toLowerCase();
    const prevP = prevSnap && prevSnap.players ? prevSnap.players[k] : null;
    const lastDeltaExp = prevP ? Number(((p.score - prevP.score) * 100).toFixed(2)) : 0;
    return {
      ...p,
      raceRank: p.raceRank || (idx + 1),
      isParty: partySet.has(k),
      isRival: rivalSet.has(k),
      isParty3: p3Set.has(k),
      isParty4: p4Set.has(k),
      isParty5: p5Set.has(k),
      lastDeltaExp
    };
  });

  const myPartyBaseDelta = computeGroupBaselineDelta(enriched.filter(p => p.isParty).map(p => p.lastDeltaExp)) || 0;
  const rivalPartyBaseDelta = computeGroupBaselineDelta(enriched.filter(p => p.isRival).map(p => p.lastDeltaExp)) || 0;
  const party3BaseDelta = computeGroupBaselineDelta(enriched.filter(p => p.isParty3).map(p => p.lastDeltaExp)) || 0;
  const party4BaseDelta = computeGroupBaselineDelta(enriched.filter(p => p.isParty4).map(p => p.lastDeltaExp)) || 0;
  const party5BaseDelta = computeGroupBaselineDelta(enriched.filter(p => p.isParty5).map(p => p.lastDeltaExp)) || 0;

  enriched.forEach(p => {
    let grpBase = rivalPartyBaseDelta;
    if (p.isParty) grpBase = myPartyBaseDelta;
    else if (p.isRival) grpBase = rivalPartyBaseDelta;
    else if (p.isParty3) grpBase = party3BaseDelta;
    else if (p.isParty4) grpBase = party4BaseDelta;
    else if (p.isParty5) grpBase = party5BaseDelta;

    p.activeBol = classifyBolFromDelta(p.lastDeltaExp, grpBase, gapHours);
  });

  const partyMembers = enriched.filter(p => p.isParty).sort((a, b) => b.score - a.score);
  const competitors = enriched.filter(p => p.isRival).sort((a, b) => b.score - a.score);

  // Detect real alerts (Level-Up, 0% EXP stagnation, or Rival overtake)
  const alerts = [];
  if (prevSnap && prevSnap.players) {
    for (const pm of partyMembers) {
      const prevM = prevSnap.players[pm.name.toLowerCase()];
      if (!prevM) continue;
      if (pm.totalLevel > prevM.totalLevel) {
        alerts.push(`🎉 **${pm.name}** subió a **Nivel ${pm.totalLevel}** (${pm.masterExp.toFixed(2)}%)!`);
      }
      if (pm.lastDeltaExp <= 0.001 && pm.totalLevel < 1800) {
        alerts.push(`⚠️ **${pm.name}** ganó \`0.00%\` en este corte (Lvl ${pm.totalLevel} - ${pm.masterExp.toFixed(2)}%). ¡Verificar spot/DC!`);
      }
    }
    for (const r of enriched.slice(0, 20)) {
      if (r.isParty) continue;
      const prevR = prevSnap.players[r.name.toLowerCase()];
      if (!prevR) continue;
      for (const pm of partyMembers) {
        const prevM = prevSnap.players[pm.name.toLowerCase()];
        if (prevM && prevR.score < prevM.score && r.score > pm.score) {
          alerts.push(`🚨 **${r.name}** (#${r.raceRank}, Lvl ${r.totalLevel} - ${r.masterExp.toFixed(2)}%) superó a **${pm.name}**!`);
        }
      }
    }
  }

  return {
    partyMembers,
    competitors,
    leaderboard: enriched.slice(0, 100),
    partyIntel: {
      myPartyBaseDelta,
      rivalPartyBaseDelta,
      party3BaseDelta,
      party4BaseDelta,
      party5BaseDelta
    },
    alerts
  };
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

// --- PvP RADAR (MTM-1, MTM-2, MTM-3) ---
async function checkPvpRadar() {
  try {
    const res = await fetchWithTimeout('https://webx.muthematrix.com/rankings/onlineplayers/', {
      headers: { 'User-Agent': UA }
    }, 15000);
    if (!res.ok) return;
    const html = await res.text();
    const cutMatch = html.match(/Ultima Actualizacion\s*@\s*([^<]+)/i);
    const cutTime = cutMatch ? cutMatch[1].trim() : null;
    if (!cutTime) return;

    const prevState = loadPvpRadarState();
    if (prevState.lastCut === cutTime) return;

    const memberToGroup = new Map();
    for (const grp of WATCHED_PVP_PARTIES) {
      for (const m of grp.members) {
        memberToGroup.set(m.toLowerCase(), { canonicalName: m, group: grp.group });
      }
    }

    const locations = [];
    const newServers = {};
    const newlyEnteredPvp = [];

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
        const name = tds[1];
        const info = memberToGroup.get(name.toLowerCase());
        if (info) {
          const map = tds[7];
          const server = tds[8];
          const isPvp = PVP_SERVERS.has(server.toUpperCase());
          const key = name.toLowerCase();
          newServers[key] = server;

          locations.push({ name: info.canonicalName, partyGroup: info.group, map, server, isPvp });

          const prevSrv = prevState.prevServers ? prevState.prevServers[key] : null;
          const wasInSamePvp = prevSrv && prevSrv.toUpperCase() === server.toUpperCase();
          if (isPvp && !wasInSamePvp) {
            newlyEnteredPvp.push({ name: info.canonicalName, group: info.group, map, server });
          }
        }
      }
    }

    if (locations.length === 0) return;

    savePvpRadarState({ lastCut: cutTime, prevServers: newServers });

    // Optional sync to Render if configured
    if (REMOTE_SYNC_URL) {
      fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/rival-locations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': ADMIN_PIN },
        body: JSON.stringify({ adminPin: ADMIN_PIN, cutTime, locations })
      }).catch(() => {});
    }

    // Minimalist PvP Discord Alert
    if (newlyEnteredPvp.length > 0 && DISCORD_WEBHOOK_URL) {
      const alertLines = newlyEnteredPvp.map(it =>
        `• **${it.name}** → 🔴 **${it.server}** | Mapa: **${it.map}**`
      );
      const messageContent = `@here\n⚔️ **¡ALERTA PvP! RIVALES DETECTADOS EN SERVIDOR PvP**\n${alertLines.join('\n')}`;

      const dRes = await fetchWithTimeout(DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: '⚔️ MU Radar PvP',
          content: messageContent
        })
      }, 15000);
      log(`🚨 PvP Radar Discord Alert sent (${newlyEnteredPvp.length} rivals in PvP)! Status: ${dRes.status}`);
    }
  } catch (err) {
    log(`⚠️ PvP Radar check error: ${err.message}`);
  }
}

// --- MAIN AUTONOMOUS RANKING SYNC ---
async function run() {
  const localHist = loadLocalHistory();
  const currentKnownCut = localHist.lastWebUpdate;

  // 1. Lightweight single-class probe ('elf') to check if MTM published a new hourly cut
  const probeRes = await fetchWithTimeout('https://webx.muthematrix.com/rankings/characters/class/elf/', {
    headers: { 'User-Agent': UA }
  }, 15000);
  const probeHtml = await probeRes.text();
  const probeParsed = parseClassHtml(probeHtml, 'elf');
  const officialCut = probeParsed.webUpdateTime;

  if (!officialCut || probeParsed.players.length === 0) {
    log('⚠️ Official probe returned 0 players (Cloudflare/red). Reintentando en el próximo ciclo.');
    return;
  }

  log(`Local cut: ${currentKnownCut || 'none'} | Official MTM cut: ${officialCut}`);
  const alreadyDelivered = (currentKnownCut === officialCut) && (localHist.lastDiscordNotifiedCut === officialCut);
  if (alreadyDelivered) {
    log('Al día. Sin cambios nuevos.');
    return;
  }
  if (currentKnownCut === officialCut && localHist.lastDiscordNotifiedCut !== officialCut) {
    log(`🔁 Reintentando envío pendiente a Discord para el corte ${officialCut}...`);
  }

  // 2. New cut detected on 'elf'! Fetch remaining 15 classes politely AND verify their cut timestamps match
  const map = new Map();
  const fetchedClasses = new Set(['elf']);
  const classCutTimes = { elf: officialCut };
  for (const pl of probeParsed.players) map.set(pl.name.toLowerCase(), pl);

  for (const c of CLASSES.slice(1)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await new Promise(res => setTimeout(res, 600 * attempt));
        const r = await fetchWithTimeout(`https://webx.muthematrix.com/rankings/characters/class/${c}/`, {
          headers: { 'User-Agent': UA }
        }, 12000);
        const t = await r.text();
        const p = parseClassHtml(t, c);
        if (p.players.length > 0) {
          fetchedClasses.add(c);
          if (p.webUpdateTime) classCutTimes[c] = p.webUpdateTime;
          for (const pl of p.players) map.set(pl.name.toLowerCase(), pl);
          break;
        }
      } catch (e) {}
    }
    await new Promise(res => setTimeout(res, 250));
  }

  log(`Fetched ${fetchedClasses.size}/16 classes.`);
  const required = ['elf', 'alchemist', 'lord', 'rune', 'gladiator', 'crusader'];
  const missingReq = required.filter(c => !fetchedClasses.has(c));
  if (missingReq.length > 0 || fetchedClasses.size < 14) {
    log(`⚠️ Aborting cut update: incomplete class scan (missing: ${missingReq.join(', ')})`);
    return;
  }

  // CRITICAL TIMESTAMP SYNC GUARD (with 12-minute max wait timeout so a stuck MTM class cache NEVER freezes reports forever):
  const officialDate = parseWebCutDate(officialCut);
  const staleClasses = required.filter(c => {
    const cTime = classCutTimes[c];
    if (!cTime) return true;
    if (currentKnownCut && currentKnownCut !== officialCut && cTime === currentKnownCut) return true;
    const cDate = parseWebCutDate(cTime);
    if (officialDate && cDate && (officialDate - cDate) > 15 * 60 * 1000) return true;
    return false;
  });
  if (staleClasses.length > 0) {
    if (!firstSeenNewCutAt || firstSeenNewCutValue !== officialCut) {
      firstSeenNewCutValue = officialCut;
      firstSeenNewCutAt = Date.now();
    }
    const waitedMin = (Date.now() - firstSeenNewCutAt) / 60000;
    if (waitedMin < 12) {
      log(`⏳ MTM sigue regenerando cachés (${Math.round(waitedMin)}/12 min): ${staleClasses.join(', ')} aún rezagadas respecto a ${officialCut}. Esperando...`);
      return;
    }
    log(`⚠️ Pasaron 12 min y ${staleClasses.join(', ')} siguen rezagadas; publicando corte ${officialCut} de todas formas para no perder reportes.`);
  }
  firstSeenNewCutAt = 0;
  firstSeenNewCutValue = null;

  const all = Array.from(map.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.gReset !== a.gReset) return b.gReset - a.gReset;
    return b.reset - a.reset;
  });

  const classCounters = {};
  all.forEach((p, i) => {
    p.raceRank = i + 1;
    classCounters[p.category] = (classCounters[p.category] || 0) + 1;
    p.classRank = classCounters[p.category];
  });

  const top100AndClasses = all.filter(p => p.raceRank <= 100 || p.classRank <= 10);

  // Deduplicate previous snapshots and find the previous cut for delta calculation
  const uniqueSnaps = [];
  const seen = new Set();
  for (const s of (localHist.snapshots || [])) {
    if (s.webUpdateTime && !seen.has(s.webUpdateTime) && s.webUpdateTime !== officialCut) {
      seen.add(s.webUpdateTime);
      uniqueSnaps.push(s);
    }
  }
  const prevSnap = uniqueSnaps.length > 0 ? uniqueSnaps[uniqueSnaps.length - 1] : null;

  // Compute complete analytics LOCALLY (Zero Render dependency!)
  const dash = computeLocalDashboardState(top100AndClasses, prevSnap, officialCut);

  // Persist snapshot locally in data/history.json (NOTE: lastDiscordNotifiedCut is ONLY updated AFTER Discord returns 2xx!)
  const alreadyNotified = (lastSentDiscordCut === officialCut) || (localHist.lastDiscordNotifiedCut === officialCut);
  const compact = {};
  top100AndClasses.forEach(p => {
    compact[p.name.toLowerCase()] = {
      name: p.name, totalLevel: p.totalLevel, masterLevel: p.masterLevel,
      masterExp: p.masterExp, score: p.score, raceRank: p.raceRank
    };
  });
  if (!localHist.snapshots.some(s => s.webUpdateTime === officialCut)) {
    localHist.snapshots.push({
      timestamp: new Date().toISOString(),
      webUpdateTime: officialCut,
      players: compact
    });
  }
  localHist.latestPlayers = top100AndClasses;
  localHist.lastWebUpdate = officialCut;
  localHist.lastFetchAt = new Date().toISOString();
  saveLocalHistory(localHist);

  // Optional best-effort push to Render (if REMOTE_SYNC_URL is set and Render is online)
  if (REMOTE_SYNC_URL) {
    try {
      await fetchWithTimeout(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': ADMIN_PIN },
        body: JSON.stringify({ adminPin: ADMIN_PIN, webUpdateTime: officialCut, players: top100AndClasses })
      }, 10000);
    } catch (e) {}
  }

  // Send single clean Tactical Report to Discord (with retry + only mark notified on 2xx!)
  if (!alreadyNotified && DISCORD_WEBHOOK_URL) {
    const alerts = dash.alerts || [];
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
      if (lines.length > 0) intelSummary = '\n' + lines.join('\n');
    }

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
      { name: '🛡️ Mi Party (5 Integrantes)', value: partyLines.join('\n') || 'Sin datos' },
      { name: '⚔️ Rivales Directos Cercanos', value: topRivals.join('\n') || 'Sin datos' },
      { name: '🏆 Tabla Top 20 de la Carrera (🛡️=Party | ⚔️=Rival)', value: top20Block }
    ];

    if (alerts.length > 0) {
      fields.push({ name: '🔔 Alertas Tácticas del Corte', value: alerts.slice(0, 8).join('\n') });
    }

    const payload = JSON.stringify({
      username: 'MU Race Command Center',
      embeds: [{
        title: `🔥 Reporte Táctico de Carrera — Rumbo a Nivel 1800`,
        color: alerts.length > 0 ? 0xf59e0b : 0x10b981,
        description: `Corte Oficial Web: **\`${officialCut}\`** • Promedio Party: **Lvl ${avgLvl} (${avgExp}%)**${intelSummary}`,
        fields,
        footer: { text: 'Mu Race Command Center • 100% Autónomo' },
        timestamp: new Date().toISOString()
      }]
    });

    let delivered = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const discordRes = await fetchWithTimeout(DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload
        }, 15000);
        if (discordRes.ok) {
          delivered = true;
          log(`✅ Autonomous Tactical Discord report sent! Status: ${discordRes.status}`);
          break;
        }
        const errText = await discordRes.text().catch(() => '');
        log(`⚠️ Discord webhook error (intento ${attempt}/3, HTTP ${discordRes.status}): ${errText.slice(0, 200)}`);
        if (discordRes.status === 400) break; // Bad payload won't succeed on immediate retry
      } catch (err) {
        log(`⚠️ Discord network/timeout error (intento ${attempt}/3): ${err.message}`);
      }
      if (attempt < 3) await new Promise(res => setTimeout(res, 3000 * attempt));
    }

    if (delivered) {
      lastSentDiscordCut = officialCut;
      localHist.lastDiscordNotifiedCut = officialCut;
      saveLocalHistory(localHist);
    } else {
      log(`❌ No se pudo entregar el corte ${officialCut} a Discord todavía; se reintentará automáticamente en 3 min.`);
    }
  }
}

const isWatchMode = process.argv.includes('--watch');

async function cycle() {
  if (isCycleRunning) {
    log('⏳ Ciclo anterior aún en curso, saltando tick para evitar solapamiento.');
    return;
  }
  isCycleRunning = true;
  try {
    await checkPvpRadar();
    await run();
  } finally {
    isCycleRunning = false;
  }
}

if (isWatchMode) {
  log('🔄 MU Auto-Sync [MODO 100% AUTÓNOMO - SIN DEPENDENCIA DE RENDER] iniciado (cada ~3 min)...');
  cycle().catch(err => log(`❌ Error en ciclo: ${err.message}`));
  setInterval(() => {
    cycle().catch(err => log(`❌ Error en ciclo: ${err.message}`));
  }, 180000);
} else {
  cycle().catch(err => {
    log(`❌ Sync script error: ${err.message}`);
    process.exit(0);
  });
}
