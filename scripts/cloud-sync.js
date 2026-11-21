const https = require('https');

const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || 'https://mtm-g18b.onrender.com';
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const DEFAULT_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8');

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

  const top100 = all.slice(0, 100).map((p, i) => ({ ...p, raceRank: i + 1 }));
  console.log(`Pushing Top ${top100.length} for new cut ${officialCut} to Render...`);

  const ingestRes = await fetch(`${REMOTE_SYNC_URL}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': ADMIN_PIN },
    body: JSON.stringify({
      adminPin: ADMIN_PIN,
      webUpdateTime: officialCut,
      players: top100
    })
  });

  const ingestData = await ingestRes.json();
  console.log('Render ingest response:', ingestRes.status, ingestData.ok);
}

run().catch(err => {
  console.error('Sync script error:', err);
  process.exit(0);
});
