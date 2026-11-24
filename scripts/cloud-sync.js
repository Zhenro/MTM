const https = require('https');
const fs = require('fs');
const path = require('path');

const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || 'https://mtm-g18b.onrender.com';
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const DEFAULT_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8');
const LOCAL_HISTORY_FILE = path.join(__dirname, '..', 'data', 'history.json');
const PVP_STATE_FILE = path.join(__dirname, '..', 'data', 'pvp-radar-state.json');
let lastSentDiscordCut = null;

const PVP_SERVERS = new Set(['MTM-1', 'MTM-2', 'MTM-3']);
const WATCHED_PVP_PARTIES = [
  { group: '⚔️ Party Rival', members: ['YABUSA', 'Naranja02', 'MAYLEN', 'Antimather', 'SMILLERS'] },
  { group: '🎯 Party 3', members: ['Th4natos', 'BICHOTAx', 'GALACTUS', 'MiaElf', 'Uzumaki'] },
  { group: '🎯 Party 4', members: ['Emito', 'DrHouse', 'Araqiel', 'ShukaKu', 'heydeNz'] }
];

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

async function checkPvpRadar() {
  try {
    const res = await fetch('https://webx.muthematrix.com/rankings/onlineplayers/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      }
    });
    if (!res.ok) return;
    const html = await res.text();
    const cutMatch = html.match(/Ultima Actualizacion\s*@\s*([^<]+)/i);
    const cutTime = cutMatch ? cutMatch[1].trim() : null;
    if (!cutTime) return;

    const prevState = loadPvpRadarState();
    if (prevState.lastCut === cutTime) {
      return; // OnlinePlayers cut hasn't changed yet
    }

    const memberToGroup = new Map();
    for (const grp of WATCHED_PVP_PARTIES) {
      for (const m of grp.members) {
        memberToGroup.set(m.toLowerCase(), { canonicalName: m, group: grp.group });
      }
    }

    const locations = [];
    const newServers = {};
    const newlyEnteredPvp = []; // Players who JUST entered MTM-1, MTM-2, or MTM-3 (or switched to a different PvP server)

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

          locations.push({
            name: info.canonicalName,
            partyGroup: info.group,
            map,
            server,
            isPvp
          });

          const prevSrv = prevState.prevServers ? prevState.prevServers[key] : null;
          const wasInSamePvp = prevSrv && prevSrv.toUpperCase() === server.toUpperCase();
          if (isPvp && !wasInSamePvp) {
            newlyEnteredPvp.push({
              name: info.canonicalName,
              group: info.group,
              map,
              server,
              prevSrv: prevSrv || 'Desconocido'
            });
          }
        }
      }
    }

    if (locations.length === 0) return;

    // Persist new cut state
    savePvpRadarState({
      lastCut: cutTime,
      prevServers: newServers
    });

    // Push live rival server/map locations to Render web dashboard
    try {
      await fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/rival-locations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': ADMIN_PIN },
        body: JSON.stringify({
          adminPin: ADMIN_PIN,
          cutTime,
          locations
        })
      });
      console.log(`🗺️  PvP Radar synced ${locations.length} rival locations to Render (Cut: ${cutTime})`);
    } catch (e) {}

    // Fire Discord Alarm ONLY if 1+ watched rivals entered a PvP server (MTM-1, MTM-2, MTM-3)
    if (newlyEnteredPvp.length > 0 && DISCORD_WEBHOOK_URL) {
      const grouped = new Map();
      for (const item of newlyEnteredPvp) {
        if (!grouped.has(item.group)) grouped.set(item.group, []);
        grouped.get(item.group).push(item);
      }

      const fields = [];
      for (const [grpName, items] of grouped.entries()) {
        const lines = items.map(it =>
          `• **${it.name}** $\\rightarrow$ 🔴 **\`${it.server}\`** | Mapa: **\`${it.map}\`** *(antes: ${it.prevSrv})*`
        );
        fields.push({
          name: `${grpName} (${items.length} en PvP)`,
          value: lines.map(l => l.replace('$\\rightarrow$', '→')).join('\n')
        });
      }

      const dRes = await fetch(DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: '⚔️ MU Radar PvP (MTM 1-2-3)',
          content: '@here ⚔️ **¡ALERTA PvP! RIVALES DETECTADOS EN SERVIDOR PvP (EXP AUMENTADA)**',
          embeds: [{
            title: `🔴 RADAR PvP — COMPETIDORES EN SERVIDOR PvP`,
            color: 0xdc2626,
            description: `Corte de Ubicaciones: **\`${cutTime}\`** • Servidores vigilados: \`MTM-1\`, \`MTM-2\`, \`MTM-3\``,
            fields,
            footer: { text: 'MU Radar PvP • Party Rival + Party 3 + Party 4' },
            timestamp: new Date().toISOString()
          }]
        })
      });
      console.log(`🚨 PvP Radar Discord Alert sent (${newlyEnteredPvp.length} rivals in PvP)! Status:`, dRes.status);
    }
  } catch (err) {
    console.warn('PvP Radar check error:', err.message);
  }
}

const CLASSES = [
  'elf', 'alchemist', 'lord', 'rune', 'gladiator', 'crusader', 'knight',
  'lancer', 'fighter', 'summoner', 'illusion', 'crusher', 'lwizard',
  'wizard', 'lemuria', 'slayer'
];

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

async function run() {
  // 1. Check current Render state first
  let renderCut = null;
  try {
    const hRes = await fetch(`${REMOTE_SYNC_URL}/api/health`);
    if (hRes.ok) {
      const hJson = await hRes.json();
      renderCut = hJson.lastWebUpdate;
      console.log(`Render current cut: ${renderCut}`);
    }
  } catch (e) {
    console.warn('Could not read Render /api/health:', e.message);
  }

  // 2. Probe 'elf' on official website
  const probeRes = await fetch('https://webx.muthematrix.com/rankings/characters/class/elf/', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  });
  const probeHtml = await probeRes.text();
  const probeParsed = parseClassHtml(probeHtml, 'elf');
  const officialCut = probeParsed.webUpdateTime;

  if (!officialCut || probeParsed.players.length === 0) {
    console.log('Official probe returned 0 players (Cloudflare challenge on runner IP). Exiting cleanly.');
    return;
  }

  console.log(`Official MTM cut: ${officialCut}`);
  if (renderCut && renderCut === officialCut) {
    console.log('Render already has the latest cut! Nothing to push.');
    return;
  }

  // 3. New cut detected! Fetch remaining 15 classes
  const map = new Map();
  const fetchedClasses = new Set(['elf']);
  for (const pl of probeParsed.players) map.set(pl.name.toLowerCase(), pl);

  for (const c of CLASSES.slice(1)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await new Promise(res => setTimeout(res, 600 * attempt));
        const r = await fetch(`https://webx.muthematrix.com/rankings/characters/class/${c}/`, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
          }
        });
        const t = await r.text();
        const p = parseClassHtml(t, c);
        if (p.players.length > 0) {
          fetchedClasses.add(c);
          for (const pl of p.players) map.set(pl.name.toLowerCase(), pl);
          break;
        }
      } catch (e) {}
    }
    await new Promise(res => setTimeout(res, 250));
  }

  console.log(`Fetched ${fetchedClasses.size}/16 classes.`);
  const required = ['elf', 'alchemist', 'lord', 'rune', 'gladiator'];
  const missingReq = required.filter(c => !fetchedClasses.has(c));
  if (missingReq.length > 0 || fetchedClasses.size < 14) {
    console.log(`Aborting push: incomplete class scan (missing: ${missingReq.join(', ')})`);
    return;
  }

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

  // Retain Overall Top 100 + Top 10 of each of the 16 classes
  const top100AndClasses = all.filter(p => p.raceRank <= 100 || p.classRank <= 10);
  console.log(`Pushing ${top100AndClasses.length} players (Top 100 + Top 10 per class) for cut ${officialCut} to Render...`);

  const ingestRes = await fetch(`${REMOTE_SYNC_URL}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': ADMIN_PIN },
    body: JSON.stringify({
      adminPin: ADMIN_PIN,
      webUpdateTime: officialCut,
      players: top100AndClasses
    })
  });

  const ingestData = await ingestRes.json();
  console.log('Render ingest response:', ingestRes.status, ingestData.ok);

  // Persist snapshot locally in data/history.json AND merge any missing snapshots from Render's /api/history-backup
  let alreadyNotifiedLocally = (lastSentDiscordCut === officialCut);
  try {
    let localHist = fs.existsSync(LOCAL_HISTORY_FILE)
      ? JSON.parse(fs.readFileSync(LOCAL_HISTORY_FILE, 'utf8'))
      : { snapshots: [], latestPlayers: [] };

    if (localHist.lastDiscordNotifiedCut === officialCut) {
      alreadyNotifiedLocally = true;
    }

    try {
      const backupRes = await fetch(`${REMOTE_SYNC_URL}/api/history-backup`);
      if (backupRes.ok) {
        const remoteHist = await backupRes.json();
        if (Array.isArray(remoteHist.snapshots)) {
          for (const rs of remoteHist.snapshots) {
            if (rs.webUpdateTime && !localHist.snapshots.some(ls => ls.webUpdateTime === rs.webUpdateTime)) {
              localHist.snapshots.push(rs);
            }
          }
        }
      }
    } catch (e) {}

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
    localHist.lastDiscordNotifiedCut = officialCut;
    localHist.lastFetchAt = new Date().toISOString();
    fs.writeFileSync(LOCAL_HISTORY_FILE, JSON.stringify(localHist, null, 2));
  } catch (e) {}

  // Only send from this worker if neither Render nor a previous cycle already notified this cut!
  const alreadySentByRender = Boolean(ingestData && ingestData.outcome && ingestData.outcome.discordSentByServer);
  if (!alreadySentByRender && !alreadyNotifiedLocally && ingestData && ingestData.state && DISCORD_WEBHOOK_URL) {
    lastSentDiscordCut = officialCut;
    const dash = ingestData.state;
    const alerts = (ingestData.outcome && ingestData.outcome.alerts) || [];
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
      if (lines.length > 0) {
        intelSummary = '\n' + lines.join('\n');
      }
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

    const discordRes = await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'MU Race Command Center',
        embeds: [{
          title: `🔥 Reporte Táctico de Carrera — Rumbo a Nivel 1800`,
          color: alerts.length > 0 ? 0xf59e0b : 0x10b981,
          description: `Corte Oficial Web: **\`${officialCut}\`** • Promedio Party: **Lvl ${avgLvl} (${avgExp}%)**${intelSummary}`,
          fields,
          footer: { text: 'Mu Race Command Center • Auto-Sync Activo' },
          timestamp: new Date().toISOString()
        }]
      })
    });
    console.log('Direct Discord notification sent from sync worker:', discordRes.status);
  }
}

const isWatchMode = process.argv.includes('--watch');
const isBackupMode = process.argv.includes('--backup') || process.env.NODE_ROLE === 'backup';

async function runWithRoleCheck() {
  if (isBackupMode) {
    try {
      const res = await fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/live-status`);
      if (res.ok) {
        const live = await res.json();
        if (live && live.checkedAt && live.nodeId && live.nodeId.endsWith('-primary')) {
          const ageSec = (Date.now() - new Date(live.checkedAt).getTime()) / 1000;
          if (ageSec < 120) {
            console.log(`💤 [Backup Cloud-Sync] Standby: PC Principal (${live.nodeId}) activa hace ${Math.round(ageSec)}s.`);
            return;
          }
          console.log(`⚡ [Backup Cloud-Sync] FAILOVER: PC Principal inactiva (${Math.round(ageSec)}s). Verificando corte...`);
        }
      }
    } catch (e) {}
  }
  await checkPvpRadar();
  await run();
}

if (isWatchMode) {
  console.log(`🔄 Auto-Sync Daemon started [${isBackupMode ? 'BACKUP FAILOVER MODE' : 'PRIMARY MODE'}] (checking official MTM cut every 2 minutes)...`);
  runWithRoleCheck().catch(console.error);
  setInterval(() => {
    runWithRoleCheck().catch(console.error);
  }, 120000);
} else {
  runWithRoleCheck().catch(err => {
    console.error('Sync script error:', err);
    process.exit(0);
  });
}
