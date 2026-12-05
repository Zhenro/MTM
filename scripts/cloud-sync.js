const fs = require('fs');
const path = require('path');
const os = require('os');

const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || ''; // Optional: leave empty for 100% Autonomous Local Mode (Zero Render dependency!)
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';
const DEFAULT_WEBHOOK_B64 = 'aHR0cHM6Ly9kaXNjb3JkLmNvbS9hcGkvd2ViaG9va3MvMTU3MzQ5MjQxODE1MjYzMjQyMC9mTGFVdHdfQmo3aHhaU0Y1cTUxUHlRN0FmOHlVN1AzWjZ5aGxXMFUwN3phOF9VWWZzSlZYNDctcWs1YkwyZ2N1YnVRRw==';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || Buffer.from(DEFAULT_WEBHOOK_B64, 'base64').toString('utf8');
const LOCAL_HISTORY_FILE = path.join(__dirname, '..', 'data', 'history.json');
const PVP_STATE_FILE = path.join(__dirname, '..', 'data', 'pvp-radar-state.json');
const BOL_LEARNING_FILE = path.join(__dirname, '..', 'data', 'bol-learning.json');

let lastSentDiscordCut = null;
let firstSeenNewCutValue = null;
let firstSeenNewCutAt = 0;
let isCycleRunning = false;

// Standard Discord-compatible ANSI codes
const ANSI = {
  RESET: '\u001b[0m',
  RED: '\u001b[1;31m',
  GREEN: '\u001b[1;32m',
  YELLOW: '\u001b[1;33m',
  MAGENTA: '\u001b[1;35m',
  CYAN: '\u001b[1;36m',
  GRAY: '\u001b[2;37m'
};

function log(msg) {
  const ts = new Date().toLocaleTimeString('es-CO', { hour12: false });
  console.log(`[${ts}] ${msg}`);
}

const FIXED_PARTY = ['aikoMe', 'AlcheFirex', 'LegnarDL', 'RuneLayz', 'Lockwood'];
const PARTY_RIVAL = ['YABUSA', 'Naranja02', 'MAYLEN', 'Antimather', 'SMILLERS'];
const PARTY_3 = ['Th4natos', 'BICHOTAx', 'GALACTUS', 'MiaElf', 'Uzumaki'];
const PARTY_4 = ['Emito', 'DrHouse', 'Araqiel', 'ShukaKu', 'heydeNz'];
const PARTY_5 = ['SeitanMoon', 'VanessaLEM', 'xXCaRLoXx', 'NECROSIS', 'DmMakenso'];

const TRACKED_PARTIES = [
  { id: 'myParty', label: 'Mi Party', shortLabel: 'Mi Party', emoji: '🛡️', members: FIXED_PARTY },
  { id: 'rival',   label: 'Party Rival', shortLabel: 'Rival   ', emoji: '⚔️', members: PARTY_RIVAL },
  { id: 'party3',  label: 'Party 3', shortLabel: 'Party 3 ', emoji: '🎯', members: PARTY_3 },
  { id: 'party4',  label: 'Party 4', shortLabel: 'Party 4 ', emoji: '🎯', members: PARTY_4 },
  { id: 'party5',  label: 'Party 5', shortLabel: 'Party 5 ', emoji: '🎯', members: PARTY_5 }
];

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

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function computeMedian(values) {
  const arr = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function computePercentile(values, p) {
  const arr = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const idx = clamp(Math.floor((arr.length - 1) * p), 0, arr.length - 1);
  return arr[idx];
}

// --- ROBUST PARTY BASELINE (MEDIAN OF ACTIVE MEMBERS) ---
function computeGroupBaselineDelta(deltas) {
  const positive = deltas.filter(d => typeof d === 'number' && d > 0.10);
  const med = computeMedian(positive);
  return med === null ? null : Number(med.toFixed(2));
}

// =========================================================================
// ADAPTIVE SELF-IMPROVING BOL ENGINE (Persisted in data/bol-learning.json)
// Learns from every valid hourly cut:
//   1. Global natural noise floor (P95 of normal within-party spread)
//   2. Per-player natural EXP ratio & sigma (e.g., main killer vs support)
//   3. Per-party normal relative pace vs the other 4 parties (catches mass-BOL
//      when 3-5 members pop BOL together, while staying immune to 2x EXP events!)
// =========================================================================
function createDefaultBolLearning() {
  return {
    version: 1,
    processedCuts: [],
    cutsLearned: 0,
    normalSpreads: [],
    players: {},
    parties: {},
    calibratedThresholds: {
      minRatio: 1.14,
      bol100Ratio: 1.22,
      bol200Ratio: 1.38,
      absFactor: 0.11
    }
  };
}

function loadBolLearning() {
  if (!fs.existsSync(BOL_LEARNING_FILE)) {
    return createDefaultBolLearning();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(BOL_LEARNING_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return createDefaultBolLearning();
    return {
      ...createDefaultBolLearning(),
      ...parsed,
      calibratedThresholds: {
        ...createDefaultBolLearning().calibratedThresholds,
        ...(parsed.calibratedThresholds || {})
      }
    };
  } catch (e) {
    return createDefaultBolLearning();
  }
}

function saveBolLearning(model) {
  if (model.processedCuts && model.processedCuts.length > 400) {
    model.processedCuts = model.processedCuts.slice(-400);
  }
  if (model.normalSpreads && model.normalSpreads.length > 300) {
    model.normalSpreads = model.normalSpreads.slice(-300);
  }
  fs.writeFileSync(BOL_LEARNING_FILE, JSON.stringify(model, null, 2));
}

function recalibrateBolThresholds(model) {
  const spreads = model.normalSpreads || [];
  if (spreads.length < 20) {
    model.calibratedThresholds = {
      minRatio: 1.14,
      bol100Ratio: 1.22,
      bol200Ratio: 1.38,
      absFactor: 0.11
    };
    return;
  }
  const p95 = computePercentile(spreads, 0.95) || 0.05;
  // Tighter variance -> sharper detection (down to 1.115x); noisy MU variance -> safer margin (up to 1.165x)
  const minRatio = Number(clamp(1 + Math.max(0.115, p95 * 1.25 + 0.03), 1.115, 1.165).toFixed(3));
  const bol100Ratio = Number(Math.max(1.21, minRatio + 0.08).toFixed(3));
  const bol200Ratio = Number(Math.max(1.37, minRatio + 0.24).toFixed(3));
  const absFactor = Number(clamp(Math.max(0.085, p95 * 1.20 + 0.025), 0.085, 0.13).toFixed(3));

  model.calibratedThresholds = { minRatio, bol100Ratio, bol200Ratio, absFactor };
}

function getPartyIdForPlayer(lowerName) {
  for (const grp of TRACKED_PARTIES) {
    if (grp.members.some(m => m.toLowerCase() === lowerName)) return grp.id;
  }
  return null;
}

// Feed a completed hourly cut (prevSnap -> currPlayersMap) into the self-learning model
function learnFromCut(model, cutId, prevPlayersMap, currPlayersMap, gapHours) {
  if (!cutId || !prevPlayersMap || !currPlayersMap) return false;
  if (model.processedCuts.includes(cutId)) return false;
  if (gapHours < 0.35 || gapHours > 2.2) return false;

  const partyDeltas = {};
  const partyRates = {};

  for (const grp of TRACKED_PARTIES) {
    const memberDeltas = [];
    for (const m of grp.members) {
      const k = m.toLowerCase();
      const curr = currPlayersMap[k];
      const prev = prevPlayersMap[k];
      if (curr && prev) {
        const d = Number(((curr.score - prev.score) * 100).toFixed(2));
        if (d > 0.10 && d < 15.0) memberDeltas.push(d);
      }
    }
    const base = computeGroupBaselineDelta(memberDeltas);
    if (base && base > 0.15) {
      partyDeltas[grp.id] = base;
      partyRates[grp.id] = Number((base / gapHours).toFixed(3));
    }
  }

  const activeRates = Object.values(partyRates);
  const serverMedianRate = computeMedian(activeRates);
  if (!serverMedianRate || serverMedianRate <= 0.10) return false;

  const currentMinRatio = (model.calibratedThresholds && model.calibratedThresholds.minRatio) || 1.14;

  // 1. Update per-party relative pace (only on normal cuts, excluding crashes or mass-BOL spikes)
  for (const grp of TRACKED_PARTIES) {
    const rate = partyRates[grp.id];
    const delta = partyDeltas[grp.id];
    if (!rate) continue;
    const rel = rate / serverMedianRate;
    const prevP = model.parties[grp.id] || { relPace: rel, samples: 0, lastRate: rate, lastDelta: delta, lastCut: cutId };
    const isStablePace = prevP.samples < 3 || (rel >= prevP.relPace * 0.82 && rel <= prevP.relPace * 1.14);
    if (isStablePace) {
      const alpha = prevP.samples < 6 ? (1 / (prevP.samples + 1)) : 0.12;
      prevP.relPace = Number((prevP.relPace * (1 - alpha) + rel * alpha).toFixed(4));
      prevP.samples += 1;
    }
    prevP.lastRate = rate;
    prevP.lastDelta = delta;
    prevP.lastCut = cutId;
    model.parties[grp.id] = prevP;
  }

  // 2. Update per-player natural ratio, variance, and global normal noise spreads
  const serverMedianDelta = serverMedianRate * gapHours;
  for (const [k, curr] of Object.entries(currPlayersMap)) {
    const prev = prevPlayersMap[k];
    if (!prev) continue;
    const delta = Number(((curr.score - prev.score) * 100).toFixed(2));
    if (delta <= 0.15 || delta > 15.0) continue;

    const pid = getPartyIdForPlayer(k);
    const refBase = pid ? partyDeltas[pid] : serverMedianDelta;
    if (!refBase || refBase <= 0.15) continue;

    const rawRatio = delta / refBase;
    // Exclude DCs/pauses (< 0.86) and potential 50%+ BOLs (>= 1.11) so outliers NEVER inflate the normal noise floor
    if (rawRatio < 0.86 || rawRatio >= Math.min(1.11, currentMinRatio - 0.01)) continue;

    const ps = model.players[k] || { normalRatio: 1.0, ratioVariance: 0.0005, samples: 0 };
    const prevExpectedRatio = ps.samples >= 4 ? clamp(ps.normalRatio, 0.92, 1.08) : 1.0;

    // Record positive natural deviation for tracked party members to self-calibrate noise floor
    if (pid) {
      const adjSpread = (rawRatio / prevExpectedRatio) - 1;
      if (adjSpread >= 0 && adjSpread < 0.105) {
        model.normalSpreads.push(Number(adjSpread.toFixed(4)));
      }
    }

    const alpha = ps.samples < 6 ? (1 / (ps.samples + 1)) : 0.15;
    const newMean = ps.normalRatio * (1 - alpha) + rawRatio * alpha;
    const diff = rawRatio - newMean;
    const newVar = ps.ratioVariance * (1 - alpha) + (diff * diff) * alpha;

    model.players[k] = {
      normalRatio: Number(clamp(newMean, 0.90, 1.10).toFixed(4)),
      ratioVariance: Number(clamp(newVar, 0.0001, 0.005).toFixed(6)),
      samples: ps.samples + 1
    };
  }

  model.processedCuts.push(cutId);
  model.cutsLearned += 1;
  recalibrateBolThresholds(model);
  return true;
}

// Bootstrap-train the model from existing historical snapshots in data/history.json on first run
function ensureBootstrappedBolModel(localHist, excludeCutId) {
  const model = loadBolLearning();
  const uniqueSnaps = [];
  const seen = new Set();
  for (const s of (localHist.snapshots || [])) {
    if (s.webUpdateTime && s.players && !seen.has(s.webUpdateTime) && s.webUpdateTime !== excludeCutId) {
      seen.add(s.webUpdateTime);
      uniqueSnaps.push(s);
    }
  }
  let learnedNow = 0;
  for (let i = 1; i < uniqueSnaps.length; i++) {
    const prevS = uniqueSnaps[i - 1];
    const currS = uniqueSnaps[i];
    const gap = getCutGapHours(prevS, currS);
    if (learnFromCut(model, currS.webUpdateTime, prevS.players, currS.players, gap)) {
      learnedNow++;
    }
  }
  if (learnedNow > 0) {
    log(`🧠 Modelo BOL auto-calibrado con ${learnedNow} cortes históricos (total: ${model.cutsLearned} cortes | umbral: +${Math.round((model.calibratedThresholds.minRatio - 1) * 100)}%).`);
  }
  return model;
}

// Classify BOL using the adaptive self-improving model
function classifyBolAdaptive(deltaExp, partyBase, playerKey, isTrackedParty, gapHours, model, massBolDeinflatedBase = null) {
  if (!deltaExp || deltaExp <= 0.15 || deltaExp > 15.0 || gapHours > 2.2) {
    return null;
  }

  const effectiveBase = massBolDeinflatedBase || partyBase;
  if (!effectiveBase || effectiveBase <= 0.12) return null;

  const th = (model && model.calibratedThresholds) || { minRatio: 1.14, bol100Ratio: 1.22, bol200Ratio: 1.38, absFactor: 0.11 };
  const ps = model && model.players ? model.players[playerKey] : null;

  // Apply learned individual player bias once enough normal cuts are observed (clamped safely to [0.92, 1.09])
  const learnedBias = (ps && ps.samples >= 5) ? clamp(ps.normalRatio, 0.92, 1.09) : 1.0;
  const expectedDelta = effectiveBase * learnedBias;

  const adjRatio = deltaExp / expectedDelta;
  const absExcess = deltaExp - expectedDelta;

  // Adaptive scale-invariant absolute dead-band (scales cleanly from Lvl 1750 to Lvl 1795 and 2x events!)
  const minRatioReq = isTrackedParty ? th.minRatio : Math.min(1.22, th.minRatio + 0.03);
  const minAbsReq = Math.max(0.06, Math.min(0.18, expectedDelta * (isTrackedParty ? th.absFactor : th.absFactor + 0.02)));

  if (absExcess < minAbsReq || adjRatio < minRatioReq) {
    return null;
  }

  // Statistical Z-score check for borderline 50% BOL once player has a solid history (>= 6 cuts)
  if (ps && ps.samples >= 6 && adjRatio < th.bol100Ratio) {
    const sigma = Math.max(0.020, Math.sqrt(ps.ratioVariance || 0.0005));
    const zScore = (adjRatio - 1) / sigma;
    if (zScore < 2.6) {
      return null;
    }
  }

  const boostPct = Math.round((adjRatio - 1) * 100);
  if (adjRatio >= th.bol200Ratio) {
    return { tier: '200%', label: `⚡ BOL 200% (+${boostPct}%)`, boostPct, ratio: Number(adjRatio.toFixed(2)) };
  }
  if (adjRatio >= th.bol100Ratio) {
    return { tier: '100%', label: `🔥 BOL 100% (+${boostPct}%)`, boostPct, ratio: Number(adjRatio.toFixed(2)) };
  }
  return { tier: '50%', label: `🧪 BOL 50% (+${boostPct}%)`, boostPct, ratio: Number(adjRatio.toFixed(2)) };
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

// --- BUILD LOCAL ANALYTICS (With Adaptive BOL + Previous-Cut Party Comparison!) ---
function computeLocalDashboardState(topPlayers, prevSnap, prevPrevSnap, currCutTime, bolModel) {
  const partySet = new Set(FIXED_PARTY.map(n => n.toLowerCase()));
  const rivalSet = new Set(PARTY_RIVAL.map(n => n.toLowerCase()));
  const p3Set = new Set(PARTY_3.map(n => n.toLowerCase()));
  const p4Set = new Set(PARTY_4.map(n => n.toLowerCase()));
  const p5Set = new Set(PARTY_5.map(n => n.toLowerCase()));

  const gapHours = prevSnap
    ? getCutGapHours(prevSnap, { webUpdateTime: currCutTime, timestamp: new Date().toISOString() })
    : 1.0;

  const prevGapHours = (prevSnap && prevPrevSnap)
    ? getCutGapHours(prevPrevSnap, prevSnap)
    : null;

  const enriched = topPlayers.map((p, idx) => {
    const k = p.name.toLowerCase();
    const prevP = prevSnap && prevSnap.players ? prevSnap.players[k] : null;
    const prevPrevP = prevPrevSnap && prevPrevSnap.players ? prevPrevSnap.players[k] : null;
    const lastDeltaExp = prevP ? Number(((p.score - prevP.score) * 100).toFixed(2)) : 0;
    const prevDeltaExp = (prevP && prevPrevP) ? Number(((prevP.score - prevPrevP.score) * 100).toFixed(2)) : null;

    let droppedSharply = false;
    if (prevP && lastDeltaExp <= 0.001 && p.totalLevel < 1800) {
      droppedSharply = true;
    } else if (prevDeltaExp !== null && prevDeltaExp > 0.25 && prevGapHours && prevGapHours <= 2.5 && gapHours <= 2.5) {
      const currRate = lastDeltaExp / gapHours;
      const prevRate = prevDeltaExp / prevGapHours;
      if (prevRate > 0 && ((currRate - prevRate) / prevRate) <= -0.25) {
        droppedSharply = true;
      }
    }

    return {
      ...p,
      raceRank: p.raceRank || (idx + 1),
      isParty: partySet.has(k),
      isRival: rivalSet.has(k),
      isParty3: p3Set.has(k),
      isParty4: p4Set.has(k),
      isParty5: p5Set.has(k),
      partyId: getPartyIdForPlayer(k),
      lastDeltaExp,
      prevDeltaExp,
      droppedSharply
    };
  });

  // Compute current and previous base EXP + hourly rates for all 5 tracked parties
  const partyBaseCurr = {};
  const partyBasePrev = {};
  const partyRatesCurr = {};

  for (const grp of TRACKED_PARTIES) {
    const currMemberDeltas = enriched.filter(p => p.partyId === grp.id).map(p => p.lastDeltaExp);
    const currBase = computeGroupBaselineDelta(currMemberDeltas) || 0;
    partyBaseCurr[grp.id] = currBase;
    if (currBase > 0.10) {
      partyRatesCurr[grp.id] = currBase / gapHours;
    }

    let prevBase = null;
    if (prevSnap && prevPrevSnap && prevSnap.players && prevPrevSnap.players) {
      const prevDeltas = [];
      for (const m of grp.members) {
        const k = m.toLowerCase();
        if (prevSnap.players[k] && prevPrevSnap.players[k]) {
          const d = Number(((prevSnap.players[k].score - prevPrevSnap.players[k].score) * 100).toFixed(2));
          if (d > 0.10) prevDeltas.push(d);
        }
      }
      prevBase = computeGroupBaselineDelta(prevDeltas);
    }
    partyBasePrev[grp.id] = prevBase;
  }

  // Server-wide median across the 5 parties (for solo players & mass-BOL de-inflation!)
  const activePartyRates = Object.values(partyRatesCurr);
  const serverMedianRate = computeMedian(activePartyRates) || 0;
  const serverMedianDelta = Number((serverMedianRate * gapHours).toFixed(2));

  // Detect Mass-BOL per party (when 3-5 members of ONE party pop BOL together while other parties stayed normal)
  const massBolDeinflated = {};
  if (activePartyRates.length >= 3 && serverMedianRate > 0.10 && bolModel && bolModel.parties) {
    for (const grp of TRACKED_PARTIES) {
      const learnedP = bolModel.parties[grp.id];
      const currRate = partyRatesCurr[grp.id];
      if (learnedP && learnedP.samples >= 5 && currRate) {
        const currRelPace = currRate / serverMedianRate;
        if (currRelPace / learnedP.relPace >= 1.15) {
          massBolDeinflated[grp.id] = Number((serverMedianRate * learnedP.relPace * gapHours).toFixed(2));
        }
      }
    }
  }

  // Classify BOL for every player using Adaptive Self-Improving Model
  enriched.forEach(p => {
    const k = p.name.toLowerCase();
    const isTracked = Boolean(p.partyId);
    const grpBase = isTracked ? partyBaseCurr[p.partyId] : serverMedianDelta;
    const deinflated = isTracked ? (massBolDeinflated[p.partyId] || null) : null;
    p.activeBol = classifyBolAdaptive(p.lastDeltaExp, grpBase, k, isTracked, gapHours, bolModel, deinflated);
  });

  // Build Party Comparison stats (vs previous cut, rate-normalized so 58m vs 65m cuts never false-alarm!)
  const partyComparisons = TRACKED_PARTIES.map(grp => {
    const currBase = partyBaseCurr[grp.id] || 0;
    const currRate = gapHours > 0 ? currBase / gapHours : 0;

    let prevBase = partyBasePrev[grp.id];
    let prevRate = (prevBase !== null && prevGapHours && prevGapHours <= 2.5) ? (prevBase / prevGapHours) : null;

    // Fallback to learned previous rate if only 1 snapshot exists in history.json
    if (prevRate === null && bolModel && bolModel.parties && bolModel.parties[grp.id] && bolModel.parties[grp.id].lastRate) {
      prevRate = bolModel.parties[grp.id].lastRate;
      prevBase = bolModel.parties[grp.id].lastDelta || prevRate;
    }

    let pctChange = null;
    let status = 'neutral'; // 'severe' | 'warn' | 'ok' | 'surge' | 'neutral'
    if (prevSnap && currBase <= 0.01) {
      status = 'severe';
      pctChange = -100;
    } else if (prevRate && prevRate > 0.05 && gapHours <= 2.5) {
      pctChange = Math.round(((currRate - prevRate) / prevRate) * 100);
      if (pctChange <= -15) status = 'severe';
      else if (pctChange <= -7) status = 'warn';
      else if (pctChange >= 12) status = 'surge';
      else status = 'ok';
    }

    return {
      id: grp.id,
      label: grp.label,
      shortLabel: grp.shortLabel,
      emoji: grp.emoji,
      currBase,
      prevBase,
      pctChange,
      status,
      massBolDetected: Boolean(massBolDeinflated[grp.id])
    };
  });

  const partyMembers = enriched.filter(p => p.isParty).sort((a, b) => b.score - a.score);
  const competitors = enriched.filter(p => p.isRival).sort((a, b) => b.score - a.score);

  // Detect real alerts (Level-Up, 0% EXP stagnation, Party EXP Drop, or Rival overtake)
  const alerts = [];
  if (prevSnap && prevSnap.players) {
    // Party EXP drop alerts
    for (const pc of partyComparisons) {
      if (pc.id === 'myParty' && pc.status === 'severe' && pc.prevBase) {
        alerts.push(`🔴 **CAÍDA DE EXP en Mi Party:** Base cayó de \`+${pc.prevBase.toFixed(2)}%\` a \`+${pc.currBase.toFixed(2)}%\` (**${pc.pctChange}%** vs corte anterior). ¡Revisar spot/buffs!`);
      } else if (pc.id !== 'myParty' && pc.status === 'severe' && pc.prevBase && pc.pctChange <= -20) {
        alerts.push(`📉 **${pc.label}** perdió **${Math.abs(pc.pctChange)}%** de EXP base (\`+${pc.prevBase.toFixed(2)}%\` → \`+${pc.currBase.toFixed(2)}%\`).`);
      }
    }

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
    for (const r of enriched.slice(0, 30)) {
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
    partyComparisons,
    partyIntel: {
      myPartyBaseDelta: partyBaseCurr.myParty || 0,
      rivalPartyBaseDelta: partyBaseCurr.rival || 0,
      party3BaseDelta: partyBaseCurr.party3 || 0,
      party4BaseDelta: partyBaseCurr.party4 || 0,
      party5BaseDelta: partyBaseCurr.party5 || 0
    },
    gapHours,
    alerts
  };
}

// --- BUILD COLOR-CODED ANSI PARTY PERFORMANCE PANEL ---
function buildPartyComparisonAnsiBlock(partyComparisons) {
  const lines = [
    'PARTY       | BASE  | VS ANT.',
    '-----------------------------------'
  ];

  for (const pc of partyComparisons) {
    const baseStr = `+${pc.currBase.toFixed(2)}%`.padStart(6, ' ');
    let icon = '⚪';
    let color = ANSI.GRAY;
    let trendStr = 'sin ref.';

    if (pc.status === 'severe') {
      icon = '🔴';
      color = ANSI.RED;
      trendStr = pc.currBase <= 0.01 ? 'CAÍDA 0%!' : `${pc.pctChange}% CAÍDA!`;
    } else if (pc.status === 'warn') {
      icon = '🟡';
      color = ANSI.YELLOW;
      trendStr = `${pc.pctChange}% bajó`;
    } else if (pc.status === 'surge') {
      icon = '🔵';
      color = ANSI.CYAN;
      trendStr = `+${pc.pctChange}% subió${pc.massBolDetected ? ' (BOL)' : ''}`;
    } else if (pc.status === 'ok') {
      icon = '🟢';
      color = ANSI.GREEN;
      const sign = pc.pctChange >= 0 ? '+' : '';
      trendStr = `${sign}${pc.pctChange}% ok`;
    }

    lines.push(`${icon} ${color}${pc.shortLabel}${ANSI.RESET} |${color}${baseStr}${ANSI.RESET}| ${color}${trendStr}${ANSI.RESET}`);
  }

  return '```ansi\n' + lines.join('\n') + '\n```';
}

// --- BUILD COLOR-CODED TOP TABLE SLICE (STRICTLY <= 1024 CHARS FOR DISCORD) ---
function buildTopTableBlock(playersSlice) {
  const header = '   #  PERSONAJE |LVL | EXP% |CORTE |BOL\n----------------------------------------\n';

  const buildRows = (useAnsi) => playersSlice.map(p => {
    const tag = p.isParty ? '🛡️' : (p.isRival ? '⚔️' : '  ');
    const rk = `#${p.raceRank}`.padEnd(3, ' ');
    const nm = (p.name || '').slice(0, 10).padEnd(10, ' ');
    const lv = String(p.totalLevel);
    const ex = `${(p.masterExp || 0).toFixed(2)}%`.padStart(6, ' ');
    const dlRaw = (p.lastDeltaExp > 0 ? `+${p.lastDeltaExp.toFixed(2)}%` : ' 0.00%').padStart(6, ' ');
    const bolRaw = p.activeBol ? `💠${p.activeBol.tier}` : ' -  ';

    let dl = dlRaw;
    let bol = bolRaw;
    if (useAnsi) {
      if (p.droppedSharply) {
        dl = `${ANSI.RED}${dlRaw}${ANSI.RESET}`;
      }
      if (p.activeBol) {
        const bCol = p.activeBol.tier === '200%' ? ANSI.MAGENTA : (p.activeBol.tier === '100%' ? ANSI.YELLOW : ANSI.CYAN);
        bol = `${bCol}${bolRaw}${ANSI.RESET}`;
      }
    }
    return `${tag}${rk} ${nm}|${lv}|${ex}|${dl}|${bol}`;
  }).join('\n');

  const ansiBlock = '```ansi\n' + header + buildRows(true) + '\n```';
  if (ansiBlock.length <= 1018) {
    return ansiBlock;
  }
  // Hard safety fallback: strip ANSI if ever close to Discord's 1024-char field limit
  return '```text\n' + header + buildRows(false) + '\n```';
}

function buildDiscordReportPayload(dash, officialCut, bolModel) {
  const alerts = dash.alerts || [];
  const avgScore = dash.partyMembers.reduce((acc, m) => acc + (m.score || 0), 0) / Math.max(1, dash.partyMembers.length);
  const avgLvl = Math.floor(avgScore);
  const avgExp = ((avgScore - avgLvl) * 100).toFixed(2);

  const partyLines = dash.partyMembers.map(p => {
    const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : `(\`0.00%\`)`;
    const bolTag = p.activeBol ? ` **[💠 BOL ${p.activeBol.tier}]**` : '';
    const dropTag = (p.droppedSharply && p.lastDeltaExp > 0) ? ' 🔻' : '';
    return `• **#${p.raceRank} ${p.name}** — Lvl **${p.totalLevel}** | Exp: **${(p.masterExp || 0).toFixed(2)}%** ${delta}${dropTag}${bolTag}`;
  });

  const topRivals = dash.competitors.slice(0, 5).map(p => {
    const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : `(\`0.00%\`)`;
    const bolTag = p.activeBol ? ` **[💠 BOL ${p.activeBol.tier}]**` : '';
    const dropTag = (p.droppedSharply && p.lastDeltaExp > 0) ? ' 🔻' : '';
    return `• **#${p.raceRank} ${p.name}** — Lvl **${p.totalLevel}** | Exp: **${p.masterExp.toFixed(2)}%** ${delta}${dropTag}${bolTag}`;
  });

  const partyComparisonBlock = buildPartyComparisonAnsiBlock(dash.partyComparisons || []);

  const top30 = (dash.leaderboard || []).slice(0, 30);
  const top1to15Block = buildTopTableBlock(top30.slice(0, 15));
  const top16to30Block = top30.length > 15 ? buildTopTableBlock(top30.slice(15, 30)) : null;

  const fields = [
    { name: '🛡️ Mi Party (5 Integrantes)', value: partyLines.join('\n') || 'Sin datos' },
    { name: '⚔️ Rivales Directos Cercanos', value: topRivals.join('\n') || 'Sin datos' },
    { name: '🏆 Tabla Top 30 de la Carrera (#1–#15) (🛡️=Party | ⚔️=Rival)', value: top1to15Block }
  ];

  if (top16to30Block) {
    fields.push({ name: '🏆 Continuación Top 30 (#16–#30)', value: top16to30Block });
  }

  if (alerts.length > 0) {
    fields.push({ name: '🔔 Alertas Tácticas del Corte', value: alerts.slice(0, 8).join('\n') });
  }

  const myPartySevere = (dash.partyComparisons || []).some(pc => pc.id === 'myParty' && pc.status === 'severe');
  const anyPartySevere = (dash.partyComparisons || []).some(pc => pc.status === 'severe');
  const embedColor = myPartySevere ? 0xef4444 : ((alerts.length > 0 || anyPartySevere) ? 0xf59e0b : 0x10b981);

  const cutsLearned = (bolModel && bolModel.cutsLearned) || 0;
  const thrPct = Math.round((((bolModel && bolModel.calibratedThresholds && bolModel.calibratedThresholds.minRatio) || 1.14) - 1) * 100);

  return {
    username: 'MU Race Command Center',
    embeds: [{
      title: `🔥 Reporte Táctico de Carrera — Rumbo a Nivel 1800`,
      color: embedColor,
      description: `Corte Oficial Web: **\`${officialCut}\`** • Promedio Party: **Lvl ${avgLvl} (${avgExp}%)**\n${partyComparisonBlock}`,
      fields,
      footer: { text: `Mu Race Command Center • 100% Autónomo • 🧠 BOL Auto-Aprendizaje: ${cutsLearned} cortes (umbral +${thrPct}%)` },
      timestamp: new Date().toISOString()
    }]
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

  // Deduplicate previous snapshots and find the previous TWO cuts (for EXP drop vs previous cut!)
  const uniqueSnaps = [];
  const seen = new Set();
  for (const s of (localHist.snapshots || [])) {
    if (s.webUpdateTime && !seen.has(s.webUpdateTime) && s.webUpdateTime !== officialCut) {
      seen.add(s.webUpdateTime);
      uniqueSnaps.push(s);
    }
  }
  const prevSnap = uniqueSnaps.length > 0 ? uniqueSnaps[uniqueSnaps.length - 1] : null;
  const prevPrevSnap = uniqueSnaps.length > 1 ? uniqueSnaps[uniqueSnaps.length - 2] : null;

  // Load & bootstrap Adaptive Self-Improving BOL Model BEFORE classifying current cut
  const bolModel = ensureBootstrappedBolModel(localHist, officialCut);

  // Compute complete analytics LOCALLY (Zero Render dependency!)
  const dash = computeLocalDashboardState(top100AndClasses, prevSnap, prevPrevSnap, officialCut, bolModel);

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

  // Feed current cut into the self-learning BOL model for FUTURE cuts and persist!
  if (prevSnap && prevSnap.players) {
    learnFromCut(bolModel, officialCut, prevSnap.players, compact, dash.gapHours);
  }
  saveBolLearning(bolModel);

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
    const payloadObj = buildDiscordReportPayload(dash, officialCut, bolModel);
    const payload = JSON.stringify(payloadObj);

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

// --- DRY-RUN SELF-TEST (Zero Discord, Zero disk writes!) ---
function runDryTest() {
  const localHist = loadLocalHistory();
  const snaps = [];
  const seen = new Set();
  for (const s of (localHist.snapshots || [])) {
    if (s.webUpdateTime && s.players && !seen.has(s.webUpdateTime)) {
      seen.add(s.webUpdateTime);
      snaps.push(s);
    }
  }
  if (snaps.length < 3) {
    console.log('Need >= 3 snapshots in data/history.json for dry-run.');
    return;
  }
  const currSnap = snaps[snaps.length - 1];
  const prevSnap = snaps[snaps.length - 2];
  const prevPrevSnap = snaps[snaps.length - 3];

  const model = createDefaultBolLearning();
  for (let i = 1; i < snaps.length - 1; i++) {
    learnFromCut(model, snaps[i].webUpdateTime, snaps[i - 1].players, snaps[i].players, getCutGapHours(snaps[i - 1], snaps[i]));
  }

  const topPlayers = Object.values(currSnap.players)
    .sort((a, b) => (a.raceRank || 999) - (b.raceRank || 999));

  const dash = computeLocalDashboardState(topPlayers, prevSnap, prevPrevSnap, currSnap.webUpdateTime, model);
  const payload = buildDiscordReportPayload(dash, currSnap.webUpdateTime, model);
  const embed = payload.embeds[0];

  console.log('=== DRY-RUN VERIFICATION (NO DISCORD SENT) ===');
  console.log('Cuts learned:', model.cutsLearned, '| Calibrated thresholds:', JSON.stringify(model.calibratedThresholds));
  console.log('Embed color:', '0x' + embed.color.toString(16));
  console.log('Description length:', embed.description.length, '(limit 4096)');
  let totalEmbedChars = embed.title.length + embed.description.length + embed.footer.text.length;
  for (const f of embed.fields) {
    console.log(`Field "${f.name}" -> length: ${f.value.length} (limit 1024)`);
    totalEmbedChars += f.name.length + f.value.length;
    if (f.value.length > 1024) {
      console.error('ERROR: Field exceeds 1024 chars!');
      process.exit(1);
    }
  }
  console.log('Total embed chars:', totalEmbedChars, '(limit 6000)');
  console.log('\n--- PREVIEW DESCRIPTION ---\n' + embed.description);
  console.log('\n--- PREVIEW TOP 1-15 ---\n' + embed.fields[2].value);
  if (embed.fields[3]) console.log('\n--- PREVIEW TOP 16-30 ---\n' + embed.fields[3].value);
  console.log('\n--- FOOTER ---\n' + embed.footer.text);
}

const isWatchMode = process.argv.includes('--watch');
const isDryRun = process.argv.includes('--dry-run');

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

if (isDryRun) {
  runDryTest();
} else if (isWatchMode) {
  log('🔄 MU Auto-Sync [MODO 100% AUTÓNOMO + BOL AUTO-APRENDIZAJE + TOP 30] iniciado (cada ~3 min)...');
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
