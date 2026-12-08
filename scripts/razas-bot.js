const fs = require('fs');
const path = require('path');

// Zero-dependency Discord Gateway Bot for /razas (Runs 24/7 on the dedicated PC - NO Render required!)
// Uses Node 24's built-in global WebSocket + local data/history.json produced by cloud-sync.js!
const DISCORD_SECRET_FILE = path.join(__dirname, '..', 'data', 'discord.secret.json');
const HISTORY_FILE = path.join(__dirname, '..', 'data', 'history.json');

function loadBotToken() {
  if (process.env.DISCORD_BOT_TOKEN) return process.env.DISCORD_BOT_TOKEN.trim();
  if (fs.existsSync(DISCORD_SECRET_FILE)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(DISCORD_SECRET_FILE, 'utf8'));
      if (cfg && cfg.botToken) return String(cfg.botToken).trim();
    } catch (e) {}
  }
  return '';
}

const BOT_TOKEN = loadBotToken();
if (!BOT_TOKEN) {
  console.error('❌ Falta botToken en data/discord.secret.json (o variable DISCORD_BOT_TOKEN).');
  process.exit(1);
}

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

function loadLatestHistory() {
  if (!fs.existsSync(HISTORY_FILE)) return { latestPlayers: [], lastWebUpdate: 'Sincronizando...' };
  try {
    return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  } catch (e) {
    return { latestPlayers: [], lastWebUpdate: 'Error leyendo historial' };
  }
}

function buildInteractiveClassRankingMessage(classIdOrIndex = 0) {
  const hist = loadLatestHistory();
  const allPlayers = Array.isArray(hist.latestPlayers) ? hist.latestPlayers : [];
  const totalPages = CLASS_DISCORD_META.length;

  let pageIdx = 0;
  if (typeof classIdOrIndex === 'number') {
    pageIdx = ((classIdOrIndex % totalPages) + totalPages) % totalPages;
  } else {
    const foundIdx = CLASS_DISCORD_META.findIndex(c => c.id === classIdOrIndex);
    pageIdx = foundIdx >= 0 ? foundIdx : 0;
  }

  const meta = CLASS_DISCORD_META[pageIdx];
  const classTop10 = {};
  for (const cm of CLASS_DISCORD_META) {
    const cList = allPlayers
      .filter(p => p.category === cm.id)
      .sort((a, b) => (b.score - a.score) || (b.gReset - a.gReset) || (b.reset - a.reset))
      .slice(0, 10);
    cList.forEach((p, i) => { p.classRank = i + 1; });
    classTop10[cm.id] = cList;
  }

  const list = classTop10[meta.id] || [];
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
      diffStr = gapLvls >= 1 ? `-${gapLvls.toFixed(2)} lvls` : `-${(gapLvls * 100).toFixed(2)}%`;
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
        description: `Corte Oficial: **\`${hist.lastWebUpdate || 'En Vivo'}\`**\n${tableBlock}`,
        footer: {
          text: `Página ${pageIdx + 1} de ${totalPages} • Top 10 ${meta.title.replace(/^[^\s]+\s+/, '')} • Diferencia exacta vs #1`
        },
        timestamp: new Date().toISOString()
      }
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 2, emoji: { name: '◀️' }, custom_id: `class_page_${prevIdx}` },
          { type: 2, style: 1, emoji: { name: '▶️' }, custom_id: `class_page_${nextIdx}` },
          { type: 2, style: 2, label: 'Actualizar', emoji: { name: '🔄' }, custom_id: `class_refresh_${pageIdx}` }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: 'class_select_menu',
            placeholder: `Elegir Raza (${meta.title})`,
            options: selectOptions
          }
        ]
      }
    ]
  };
}

async function respondToInteraction(interactionId, interactionToken, responseBody) {
  const url = `https://discord.com/api/v10/interactions/${interactionId}/${interactionToken}/callback`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(responseBody)
  });
  if (!res.ok) {
    const txt = await res.text();
    console.error('Interaction callback error:', res.status, txt);
  }
}

let ws = null;
let heartbeatTimer = null;
let lastSeq = null;

function connectGateway() {
  console.log('🤖 Conectando Bot Interactivo /razas al Gateway de Discord (Modo Local 24/7)...');
  ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');

  ws.addEventListener('open', () => {
    console.log('✅ WebSocket abierto con Discord Gateway.');
  });

  ws.addEventListener('message', async (event) => {
    try {
      const payload = JSON.parse(event.data);
      const { op, t, s, d } = payload;
      if (s !== null && s !== undefined) lastSeq = s;

      // OP 10: Hello -> Start heartbeat & Identify
      if (op === 10) {
        const intervalMs = d.heartbeat_interval || 41250;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 1, d: lastSeq }));
          }
        }, intervalMs);

        ws.send(JSON.stringify({
          op: 2,
          d: {
            token: BOT_TOKEN,
            intents: 0, // Interactions (/razas & buttons) require ZERO privileged intents!
            properties: { os: 'windows', browser: 'mtm-race-bot', device: 'mtm-race-bot' }
          }
        }));
      }

      if (op === 0 && t === 'READY') {
        console.log(`🟢 Bot /razas ONLINE en Discord como ${d.user.username}#${d.user.discriminator} (0 dependencia de Render!)`);
      }

      if (op === 0 && t === 'INTERACTION_CREATE') {
        if (d.type === 2) {
          // Slash command /razas
          const optClass = d.data && d.data.options && d.data.options[0] ? d.data.options[0].value : 0;
          const msgData = buildInteractiveClassRankingMessage(optClass);
          await respondToInteraction(d.id, d.token, { type: 4, data: msgData });
        } else if (d.type === 3) {
          // Buttons or Select Menu
          const customId = (d.data && d.data.custom_id) || '';
          let targetIdx = 0;
          if (customId.startsWith('class_page_')) targetIdx = parseInt(customId.replace('class_page_', ''), 10) || 0;
          else if (customId.startsWith('class_refresh_')) targetIdx = parseInt(customId.replace('class_refresh_', ''), 10) || 0;
          else if (customId === 'class_select_menu') targetIdx = parseInt((d.data.values && d.data.values[0]) || '0', 10) || 0;

          const msgData = buildInteractiveClassRankingMessage(targetIdx);
          await respondToInteraction(d.id, d.token, { type: 7, data: msgData });
        }
      }

      // OP 7: Reconnect requested by Discord
      if (op === 7) {
        console.log('🔄 Discord solicitó reconexión...');
        ws.close();
      }
    } catch (err) {
      console.error('Gateway message error:', err.message);
    }
  });

  ws.addEventListener('close', (ev) => {
    console.warn(`⚠️ Gateway cerrado (code=${ev.code}). Reconectando en 5s...`);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    setTimeout(connectGateway, 5000);
  });

  ws.addEventListener('error', (err) => {
    console.error('WebSocket error:', err.message || err);
  });
}

connectGateway();
