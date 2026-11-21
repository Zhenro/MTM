const https = require('https');
const fs = require('fs');
const path = require('path');

const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || 'https://mtm-g18b.onrender.com';
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const DEFAULT_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8');
const LOCAL_HISTORY_FILE = path.join(__dirname, '..', 'data', 'history.json');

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
  try {
    let localHist = fs.existsSync(LOCAL_HISTORY_FILE)
      ? JSON.parse(fs.readFileSync(LOCAL_HISTORY_FILE, 'utf8'))
      : { snapshots: [], latestPlayers: [] };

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
    localHist.lastFetchAt = new Date().toISOString();
    fs.writeFileSync(LOCAL_HISTORY_FILE, JSON.stringify(localHist, null, 2));
  } catch (e) {}

  // Only send from this worker if Render's shared IP did NOT already deliver the Discord message!
  const alreadySentByRender = Boolean(ingestData && ingestData.outcome && ingestData.outcome.discordSentByServer);
  if (!alreadySentByRender && ingestData && ingestData.state && DISCORD_WEBHOOK_URL) {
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

    // Send 2nd & 3rd embeds with Top 10 of all 16 classes
    const CLASS_META = [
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
    const classTop10 = dash.classTop10 || {};
    const classFields = [];
    for (const cm of CLASS_META) {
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
      classFields.push({ name: `${cm.title} (Top ${list.length})`, value: block });
    }
    for (let i = 0; i < classFields.length; i += 8) {
      await new Promise(r => setTimeout(r, 450));
      const chunk = classFields.slice(i, i + 8);
      const partNum = Math.floor(i / 8) + 1;
      const totalParts = Math.ceil(classFields.length / 8);
      await fetch(DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'MU Race Command Center',
          embeds: [{
            title: `⚔️ Ranking por Raza — Top 10 de cada Clase (Parte ${partNum}/${totalParts})`,
            color: 0x6366f1,
            description: `Corte Oficial Web: **\`${officialCut}\`** • (🛡️=Mi Party | ⚔️=Rival)`,
            fields: chunk,
            footer: { text: `Mu Race Command Center • Desglose 16 Razas (${partNum}/${totalParts})` },
            timestamp: new Date().toISOString()
          }]
        })
      });
    }
  }
}

const isWatchMode = process.argv.includes('--watch');
if (isWatchMode) {
  console.log('🔄 Auto-Sync Daemon started (checking official MTM cut every 2 minutes)...');
  run().catch(console.error);
  setInterval(() => {
    run().catch(console.error);
  }, 120000);
} else {
  run().catch(err => {
    console.error('Sync script error:', err);
    process.exit(0);
  });
}
