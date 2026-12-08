const fs = require('fs');
const path = require('path');
const os = require('os');

const REMOTE_SYNC_URL = process.env.REMOTE_SYNC_URL || ''; // Optional: leave empty for 100% Autonomous Local Mode (Zero Render dependency!)
const ADMIN_PIN = process.env.ADMIN_PIN || '1800';

const LOCAL_HISTORY_FILE = path.join(__dirname, '..', 'data', 'history.json');
const PVP_STATE_FILE = path.join(__dirname, '..', 'data', 'pvp-radar-state.json');
const BOL_LEARNING_FILE = path.join(__dirname, '..', 'data', 'bol-learning.json');
const DISCORD_SECRET_FILE = path.join(__dirname, '..', 'data', 'discord.secret.json');
const ACCOUNTS_SECRET_FILE = path.join(__dirname, '..', 'data', 'accounts.secret.json');
const SHEETS_SECRET_FILE = path.join(__dirname, '..', 'data', 'sheets.secret.json');
const CSV_AUDIT_FILE = path.join(__dirname, '..', 'data', 'cuts-audit.csv');

function loadDiscordWebhookUrl() {
  if (process.env.DISCORD_WEBHOOK_URL) return process.env.DISCORD_WEBHOOK_URL.trim();
  for (const fp of [DISCORD_SECRET_FILE, ACCOUNTS_SECRET_FILE]) {
    if (!fs.existsSync(fp)) continue;
    try {
      const cfg = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const url = cfg.alertsWebhookUrl || cfg.discordWebhookUrl || cfg.webhookUrl || '';
      if (url && url.startsWith('http')) return url.trim();
    } catch (e) {}
  }
  return '';
}

const DISCORD_WEBHOOK_URL = loadDiscordWebhookUrl();

// Empirical Season 22 level EXP scaling (~1.8% more EXP required per level around Lvl 1750-1800)
const LEVEL_EXP_GROWTH = 1.018;
const REF_LEVEL = 1755;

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
  { id: 'myParty', label: 'Mi Party', shortLabel: 'MiParty', emoji: '🛡️', members: FIXED_PARTY },
  { id: 'rival',   label: 'Party Rival', shortLabel: 'Rival  ', emoji: '⚔️', members: PARTY_RIVAL },
  { id: 'party3',  label: 'Party 3', shortLabel: 'Party 3', emoji: '🎯', members: PARTY_3 },
  { id: 'party4',  label: 'Party 4', shortLabel: 'Party 4', emoji: '🎯', members: PARTY_4 },
  { id: 'party5',  label: 'Party 5', shortLabel: 'Party 5', emoji: '🎯', members: PARTY_5 }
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

// --- LOCAL STORAGE HELPERS ---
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

function loadSheetsConfig() {
  if (process.env.GOOGLE_SHEETS_WEBHOOK_URL) {
    return {
      webhookUrl: process.env.GOOGLE_SHEETS_WEBHOOK_URL.trim(),
      secret: process.env.GOOGLE_SHEETS_SECRET || 'MTM1800'
    };
  }
  if (!fs.existsSync(SHEETS_SECRET_FILE)) return null;
  try {
    const cfg = JSON.parse(fs.readFileSync(SHEETS_SECRET_FILE, 'utf8'));
    if (cfg && cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) {
      return { webhookUrl: cfg.webhookUrl.trim(), secret: cfg.secret || 'MTM1800' };
    }
  } catch (e) {}
  return null;
}

// --- DATE, MATH & LEVEL-SCALING HELPERS ---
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
  return Math.max(0.0, Math.abs(dB - dA) / 3600000);
}

// Exact per-class elapsed hours between two snapshots (fixes MTM staggered class cache drift!)
function getExactClassGapHours(category, prevSnap, currClassCutTimes, fallbackCutTime, fallbackGapHours) {
  if (!prevSnap) return fallbackGapHours || 1.0;
  const currClassCut = (currClassCutTimes && category && currClassCutTimes[category]) || null;
  const prevClassCut = (prevSnap.classCutTimes && category && prevSnap.classCutTimes[category]) || null;

  if (currClassCut && prevClassCut) {
    if (currClassCut === prevClassCut) {
      return 0; // Stale class cache did not advance at all!
    }
    const dPrev = parseWebCutDate(prevClassCut, prevSnap.timestamp);
    const dCurr = parseWebCutDate(currClassCut, new Date().toISOString());
    if (dPrev && dCurr) {
      const h = Math.abs(dCurr - dPrev) / 3600000;
      if (h >= 0.25 && h <= 4.0) return h;
    }
  }
  return fallbackGapHours > 0 ? fallbackGapHours : 1.0;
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

// Convert a player's %/h at `fromLevel` to equivalent %/h at `toLevel`
function levelAdjustRate(rate, fromLevel, toLevel) {
  if (!rate || !fromLevel || !toLevel) return rate;
  const diff = clamp(fromLevel - toLevel, -25, 25);
  return rate * Math.pow(LEVEL_EXP_GROWTH, diff);
}

// Robust Unboosted Party Baseline (Cluster-based):
// Finds the lowest TIGHT cluster of >= 2 active members (within 7% of each other).
// - Immune to 1 DC/slow outlier (e.g. [0.76, 0.89, 0.89, 0.90, 0.90] -> skips 0.76, returns 0.895)
// - Immune to 3/5 members popping BOL together (e.g. [3.89, 3.91, 4.52, 4.52, 5.43] -> returns 3.90!)
// Optional `serverFloorRef` also catches 4/5 BOL (when lowest 1 member matches the server's clean unboosted floor).
function computeGroupBaseline(values, serverFloorRef = null) {
  const arr = values.filter(d => typeof d === 'number' && Number.isFinite(d) && d > 0.10).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  if (arr.length <= 2) return Number(computeMedian(arr).toFixed(2));

  // If 4/5 popped BOL, arr[0] is isolated below arr[1] but matches the clean server floor (within +-12%)
  if (serverFloorRef && serverFloorRef > 0.15) {
    if ((arr[1] / arr[0]) > 1.10 && arr[0] >= serverFloorRef * 0.88 && arr[0] <= serverFloorRef * 1.12) {
      return Number(arr[0].toFixed(2));
    }
  }

  for (let i = 0; i < arr.length - 1; i++) {
    if ((arr[i + 1] / arr[i]) <= 1.07) {
      const cluster = [arr[i]];
      for (let j = i + 1; j < arr.length; j++) {
        if ((arr[j] / arr[i]) <= 1.08) cluster.push(arr[j]);
        else break;
      }
      return Number(computeMedian(cluster).toFixed(2));
    }
  }

  // Fallback when all values are dispersed: use 2nd lowest active member (ignores 1 DC & top BOL spikes)
  return Number(arr[1].toFixed(2));
}

function getPartyIdForPlayer(lowerName) {
  for (const grp of TRACKED_PARTIES) {
    if (grp.members.some(m => m.toLowerCase() === lowerName)) return grp.id;
  }
  return null;
}

function getPartyLabel(partyId) {
  const found = TRACKED_PARTIES.find(g => g.id === partyId);
  return found ? found.label : 'Otros';
}

// =========================================================================
// ADAPTIVE SELF-IMPROVING BOL ENGINE v2 (Persisted in data/bol-learning.json)
//   1. Works on EXACT per-class hourly rates (%/h) & level-normalized EXP
//   2. Learns per-player natural ratio & sigma (killer vs support)
//   3. Learns per-party normal relative pace vs the other 4 parties (catches mass-BOL
//      while staying immune to global 2x EXP / Happy Hour events!)
//   4. Detects partial/sustained mid-cut BOL (2 consecutive cuts >= +7%)
//   5. Tracks rolling 24-hour BOL count per player & per party
// =========================================================================
function createDefaultBolLearning() {
  return {
    version: 4,
    processedCuts: [],
    cutsLearned: 0,
    normalSpreads: [],
    players: {},
    parties: {},
    regime: {
      serverBaseRate: 0,
      samples: 0,
      lastShiftCut: null
    },
    lastExcess: {},
    bolEvents: [],
    calibratedThresholds: {
      minRatio: 1.125,
      unit50Pct: 16.0,
      absFactor: 0.105,
      avgBaseSigmaPct: 5.5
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
    const def = createDefaultBolLearning();
    return {
      ...def,
      ...parsed,
      regime: { ...def.regime, ...(parsed.regime || {}) },
      calibratedThresholds: {
        ...def.calibratedThresholds,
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
  // Prune bolEvents older than 30h to keep file compact
  const cutoff = Date.now() - (30 * 3600 * 1000);
  if (Array.isArray(model.bolEvents)) {
    model.bolEvents = model.bolEvents.filter(ev => (ev.ts || 0) >= cutoff);
  }
  fs.writeFileSync(BOL_LEARNING_FILE, JSON.stringify(model, null, 2));
}

function recalibrateBolThresholds(model) {
  const spreads = model.normalSpreads || [];
  const prevUnit = (model.calibratedThresholds && model.calibratedThresholds.unit50Pct) || 16.0;

  // Compute average learned Base EXP volatility (sigma %) across tracked parties
  const partySigmas = [];
  for (const grp of TRACKED_PARTIES) {
    const lp = model.parties && model.parties[grp.id];
    if (lp && (lp.baseSamples || 0) >= 3 && typeof lp.baseRateVar === 'number') {
      partySigmas.push(clamp(Math.sqrt(lp.baseRateVar) * 100, 3.0, 9.5));
    }
  }
  const avgBaseSigmaPct = partySigmas.length > 0
    ? Number((partySigmas.reduce((a, b) => a + b, 0) / partySigmas.length).toFixed(1))
    : 5.5;

  if (spreads.length < 20) {
    model.calibratedThresholds = {
      minRatio: 1.125,
      unit50Pct: prevUnit,
      absFactor: 0.105,
      avgBaseSigmaPct
    };
    return;
  }
  const p95 = computePercentile(spreads, 0.95) || 0.05;
  const minRatio = Number(clamp(1 + Math.max(0.11, p95 * 1.25 + 0.025), 1.11, 1.155).toFixed(3));
  const absFactor = Number(clamp(Math.max(0.085, p95 * 1.20 + 0.025), 0.085, 0.125).toFixed(3));
  model.calibratedThresholds = { minRatio, unit50Pct: prevUnit, absFactor, avgBaseSigmaPct };
}

// Return learned expected base rate (at partyMedLevel) + adaptive warn/severe drop thresholds for a party
function getLearnedPartyBaseProfile(model, partyId, partyMedLevel) {
  const lp = model && model.parties ? model.parties[partyId] : null;
  if (!lp || !lp.baseRateEma || lp.baseRateEma <= 0.10) {
    return { expectedRate: null, warnPct: -12, severePct: -20, sigmaPct: 5.5, baseSamples: 0 };
  }

  // Blend EWMA with rolling median of recent clean cuts so single spikes don't distort expected base
  const recent = Array.isArray(lp.recentCleanRates) ? lp.recentCleanRates : [];
  const recentMed = recent.length >= 3 ? computeMedian(recent) : lp.baseRateEma;
  const blendedNorm = (lp.baseRateEma * 0.6) + ((recentMed || lp.baseRateEma) * 0.4);
  const expectedRate = Number(levelAdjustRate(blendedNorm, REF_LEVEL, partyMedLevel || REF_LEVEL).toFixed(2));

  const baseSamples = lp.baseSamples || 0;
  let sigmaPct = 5.5;
  let warnPct = -12;
  let severePct = -20;

  if (baseSamples >= 4 && typeof lp.baseRateVar === 'number') {
    sigmaPct = Number(clamp(Math.sqrt(lp.baseRateVar) * 100, 3.0, 9.0).toFixed(1));
    warnPct = -Math.round(clamp(Math.max(10, sigmaPct * 2.1), 10, 16));
    severePct = -Math.round(clamp(Math.max(18, sigmaPct * 3.2), 18, 26));
  }

  return { expectedRate, warnPct, severePct, sigmaPct, baseSamples };
}

function recordBolEvents(model, cutId, cutDateMs, enrichedPlayers) {
  if (!Array.isArray(model.bolEvents)) model.bolEvents = [];
  const existingKeys = new Set(model.bolEvents.map(e => `${e.cutId}|${e.playerKey}`));
  const ts = cutDateMs || Date.now();
  for (const p of enrichedPlayers) {
    if (!p.activeBol) continue;
    const pk = p.name.toLowerCase();
    const dedupKey = `${cutId}|${pk}`;
    if (existingKeys.has(dedupKey)) continue;
    model.bolEvents.push({
      cutId,
      ts,
      playerKey: pk,
      name: p.name,
      partyId: p.partyId || null,
      tier: p.activeBol.tier,
      boostPct: p.activeBol.boostPct
    });
    existingKeys.add(dedupKey);
  }
}

function computeBol24hCounts(model, refTimeMs, currentEnriched = []) {
  const nowMs = refTimeMs || Date.now();
  const windowStart = nowMs - (24 * 3600 * 1000);
  const byPlayer = {};
  const byParty = { myParty: 0, rival: 0, party3: 0, party4: 0, party5: 0 };
  const counted = new Set();

  for (const ev of (model.bolEvents || [])) {
    if ((ev.ts || 0) < windowStart || (ev.ts || 0) > nowMs + 60000) continue;
    const dedup = `${ev.cutId}|${ev.playerKey}`;
    if (counted.has(dedup)) continue;
    counted.add(dedup);
    byPlayer[ev.playerKey] = (byPlayer[ev.playerKey] || 0) + 1;
    if (ev.partyId && byParty[ev.partyId] !== undefined) {
      byParty[ev.partyId] += 1;
    }
  }

  // Include current cut BOLs if not yet recorded in model.bolEvents
  for (const p of currentEnriched) {
    if (!p.activeBol) continue;
    const pk = p.name.toLowerCase();
    const dedup = `${p._cutId || 'curr'}|${pk}`;
    if (counted.has(dedup)) continue;
    counted.add(dedup);
    byPlayer[pk] = (byPlayer[pk] || 0) + 1;
    if (p.partyId && byParty[p.partyId] !== undefined) {
      byParty[p.partyId] += 1;
    }
  }

  return { byPlayer, byParty };
}

// Feed a completed hourly cut into the self-learning model (using exact per-class hourly rates & level scaling!)
function learnFromCut(model, cutId, prevSnap, currPlayersMap, currClassCutTimes, fallbackGapHours) {
  if (!cutId || !prevSnap || !prevSnap.players || !currPlayersMap) return false;
  if (model.processedCuts.includes(cutId)) return false;
  if (fallbackGapHours < 0.35 || fallbackGapHours > 2.2) return false;

  const prevPlayersMap = prevSnap.players;
  const partyRates = {};
  const partyNormRates = {}; // Level-normalized to REF_LEVEL for fair cross-party pace comparison
  const partyMedLevels = {};
  const partyDeltas = {};

  for (const grp of TRACKED_PARTIES) {
    const memberRates = [];
    const memberDeltas = [];
    const memberLevels = [];
    for (const m of grp.members) {
      const k = m.toLowerCase();
      const curr = currPlayersMap[k];
      const prev = prevPlayersMap[k];
      if (curr && prev) {
        const gHours = getExactClassGapHours(curr.category, prevSnap, currClassCutTimes, cutId, fallbackGapHours);
        if (gHours < 0.25 || gHours > 2.5) continue;
        const d = Number(((curr.score - prev.score) * 100).toFixed(2));
        if (d > 0.10 && d < 15.0) {
          const rate = d / gHours;
          memberDeltas.push(d);
          memberRates.push(rate);
          if (curr.totalLevel) memberLevels.push(curr.totalLevel);
        }
      }
    }
    const baseRate = computeGroupBaseline(memberRates);
    const baseDelta = computeGroupBaseline(memberDeltas);
    const medLvl = computeMedian(memberLevels) || REF_LEVEL;
    if (baseRate && baseRate > 0.12) {
      partyRates[grp.id] = baseRate;
      partyDeltas[grp.id] = baseDelta || baseRate;
      partyMedLevels[grp.id] = medLvl;
      partyNormRates[grp.id] = levelAdjustRate(baseRate, medLvl, REF_LEVEL);
    }
  }

  const activeNormRates = Object.values(partyNormRates);
  const serverMedianNormRate = computeGroupBaseline(activeNormRates) || computeMedian(activeNormRates);
  if (!serverMedianNormRate || serverMedianNormRate <= 0.10) return false;

  const currentMinRatio = (model.calibratedThresholds && model.calibratedThresholds.minRatio) || 1.125;

  // Detect Global Server EXP Regime Shift (e.g. Normal <-> VIP <-> 2x Event affecting >= 3 parties together)
  if (!model.regime) model.regime = { serverBaseRate: 0, samples: 0, lastShiftCut: null };
  let isRegimeShift = false;
  if (model.regime.serverBaseRate > 0.10 && model.regime.samples >= 2) {
    const serverRatio = serverMedianNormRate / model.regime.serverBaseRate;
    const partyShiftVotes = TRACKED_PARTIES.filter(grp => {
      const nr = partyNormRates[grp.id];
      const lp = model.parties[grp.id];
      if (!nr || !lp || !lp.baseRateEma) return false;
      const r = nr / lp.baseRateEma;
      return serverRatio >= 1.16 ? r >= 1.14 : (serverRatio <= 0.84 ? r <= 0.86 : false);
    }).length;
    if ((serverRatio >= 1.16 || serverRatio <= 0.84) && partyShiftVotes >= 3) {
      isRegimeShift = true;
    }
  }

  if (isRegimeShift || model.regime.samples === 0) {
    model.regime = {
      serverBaseRate: Number(serverMedianNormRate.toFixed(3)),
      samples: 1,
      lastShiftCut: cutId
    };
  } else {
    const rAlpha = model.regime.samples < 6 ? (1 / (model.regime.samples + 1)) : 0.15;
    model.regime.serverBaseRate = Number((model.regime.serverBaseRate * (1 - rAlpha) + serverMedianNormRate * rAlpha).toFixed(3));
    model.regime.samples += 1;
  }

  // 1. Update per-party relative pace + learned Base EXP rate & volatility (sigma)
  for (const grp of TRACKED_PARTIES) {
    const normRate = partyNormRates[grp.id];
    const rate = partyRates[grp.id];
    const delta = partyDeltas[grp.id];
    if (!normRate || !rate) continue;

    const rel = normRate / serverMedianNormRate;
    const prevP = model.parties[grp.id] || {
      relPace: rel,
      samples: 0,
      baseRateEma: normRate,
      baseRateVar: 0.0025, // ~5% initial volatility
      baseSamples: 0,
      recentCleanRates: [],
      consecutiveLowCuts: 0,
      lastRate: rate,
      lastDelta: delta,
      lastCut: cutId
    };

    // Relative pace across the 5 parties (regime-invariant!)
    const isStablePace = prevP.samples < 3 || (rel >= prevP.relPace * 0.82 && rel <= prevP.relPace * 1.14);
    if (isStablePace) {
      const alpha = prevP.samples < 6 ? (1 / (prevP.samples + 1)) : 0.12;
      prevP.relPace = Number((prevP.relPace * (1 - alpha) + rel * alpha).toFixed(4));
      prevP.samples += 1;
    }

    // Regime-aware Base EXP rate & volatility learning
    if (isRegimeShift || !prevP.baseRateEma || (prevP.baseSamples || 0) === 0) {
      prevP.baseRateEma = Number(normRate.toFixed(3));
      prevP.baseSamples = 1;
      prevP.recentCleanRates = [Number(normRate.toFixed(3))];
      prevP.consecutiveLowCuts = 0;
    } else {
      const ratioVsBase = normRate / prevP.baseRateEma;
      const isLowCrash = ratioVsBase < 0.85;
      const isMassBolSpike = ratioVsBase > 1.15;

      if (isLowCrash) {
        prevP.consecutiveLowCuts = (prevP.consecutiveLowCuts || 0) + 1;
        // Guardrail: DO NOT let a 1-5 hour crash drag the learned baseline down (so sustained drops stay RED!).
        // Only adapt gently if a party permanently stays at a weaker spot for >= 6 consecutive cuts.
        if (prevP.consecutiveLowCuts >= 6) {
          prevP.baseRateEma = Number((prevP.baseRateEma * 0.78 + normRate * 0.22).toFixed(3));
          prevP.recentCleanRates = [...(prevP.recentCleanRates || []).slice(-7), Number(normRate.toFixed(3))];
        }
      } else if (!isMassBolSpike) {
        prevP.consecutiveLowCuts = 0;
        const bSamples = prevP.baseSamples || 0;
        const bAlpha = bSamples < 5 ? (1 / (bSamples + 1)) : 0.16;
        const relDiff = (normRate / prevP.baseRateEma) - 1;
        prevP.baseRateEma = Number((prevP.baseRateEma * (1 - bAlpha) + normRate * bAlpha).toFixed(3));
        const prevVar = typeof prevP.baseRateVar === 'number' ? prevP.baseRateVar : 0.0025;
        prevP.baseRateVar = Number(clamp(prevVar * (1 - bAlpha) + (relDiff * relDiff) * bAlpha, 0.0006, 0.009).toFixed(6));
        prevP.baseSamples = bSamples + 1;
        prevP.recentCleanRates = [...(prevP.recentCleanRates || []).slice(-7), Number(normRate.toFixed(3))];
      }
    }

    prevP.lastRate = rate;
    prevP.lastDelta = delta;
    prevP.lastCut = cutId;
    model.parties[grp.id] = prevP;
  }

  // 2. Update per-player natural ratio, sigma, and global normal noise spreads (level-adjusted!)
  for (const [k, curr] of Object.entries(currPlayersMap)) {
    const prev = prevPlayersMap[k];
    if (!prev) continue;
    const gHours = getExactClassGapHours(curr.category, prevSnap, currClassCutTimes, cutId, fallbackGapHours);
    if (gHours < 0.25 || gHours > 2.5) continue;

    const delta = Number(((curr.score - prev.score) * 100).toFixed(2));
    if (delta <= 0.15 || delta > 15.0) continue;
    const rate = delta / gHours;

    const pid = getPartyIdForPlayer(k);
    const refBaseRate = pid ? partyRates[pid] : levelAdjustRate(serverMedianNormRate, REF_LEVEL, curr.totalLevel || REF_LEVEL);
    const refLvl = pid ? (partyMedLevels[pid] || curr.totalLevel || REF_LEVEL) : (curr.totalLevel || REF_LEVEL);
    if (!refBaseRate || refBaseRate <= 0.12) continue;

    const levelExpectedBase = levelAdjustRate(refBaseRate, refLvl, curr.totalLevel || refLvl);
    const rawRatio = rate / levelExpectedBase;

    // Exclude DCs/pauses (< 0.86) and potential 50%+ BOLs (>= 1.11) so outliers never poison the baseline
    if (rawRatio < 0.86 || rawRatio >= Math.min(1.11, currentMinRatio - 0.01)) continue;

    const ps = model.players[k] || { normalRatio: 1.0, ratioVariance: 0.0005, samples: 0 };
    const prevExpectedRatio = ps.samples >= 4 ? clamp(ps.normalRatio, 0.92, 1.08) : 1.0;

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

// Bootstrap-train the model from existing historical snapshots in data/history.json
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
    if (learnFromCut(model, currS.webUpdateTime, prevS, currS.players, currS.classCutTimes || null, gap)) {
      learnedNow++;
    }
  }
  if (learnedNow > 0) {
    log(`🧠 Modelo BOL auto-calibrado con ${learnedNow} cortes históricos (total: ${model.cutsLearned} cortes | umbral: +${Math.round((model.calibratedThresholds.minRatio - 1) * 100)}%).`);
  }
  return model;
}

// Show the REAL extra EXP% gained with BOL (immune to 30-min mixed BOL combos like 50+200!)
function mapBoostToBolTier(boostPct, adjRatio) {
  const colorKey = boostPct >= 45 ? 'MAGENTA' : (boostPct >= 28 ? 'YELLOW' : 'CYAN');
  const pctStr = `+${boostPct}%`;

  return {
    tier: pctStr,
    shortTag: `💠${pctStr}`,
    colorKey,
    boostPct,
    sheetLabel: pctStr,
    discordTag: `**[💠 ${pctStr}]**`,
    ratio: Number(adjRatio.toFixed(2)),
    isPartial: false
  };
}

// Classify BOL using exact hourly rate, level adjustment, adaptive thresholds, AND 30m mixed-BOL scale!
function classifyBolAdaptive(params) {
  const {
    hourlyRate, deltaExp, refBaseRate, refLevel, playerLevel, playerKey,
    isTrackedParty, gapHours, cutId, cutDateMs, model, massBolDeinflatedRate
  } = params;

  if (!hourlyRate || !deltaExp || deltaExp <= 0.15 || deltaExp > 18.0 || gapHours <= 0 || gapHours > 2.2) {
    return { bol: null, adjRatio: 1.0, expectedRate: refBaseRate || 0 };
  }

  const effectiveBaseRate = massBolDeinflatedRate || refBaseRate;
  if (!effectiveBaseRate || effectiveBaseRate <= 0.12) {
    return { bol: null, adjRatio: 1.0, expectedRate: 0 };
  }

  const th = (model && model.calibratedThresholds) || { minRatio: 1.125, unit50Pct: 16.0, absFactor: 0.105 };
  const ps = model && model.players ? model.players[playerKey] : null;

  // Apply level curve adjustment + learned individual killer/support bias
  const levelAdjustedBase = levelAdjustRate(effectiveBaseRate, refLevel || REF_LEVEL, playerLevel || refLevel || REF_LEVEL);
  const learnedBias = (ps && ps.samples >= 5) ? clamp(ps.normalRatio, 0.92, 1.08) : 1.0;
  const expectedRate = levelAdjustedBase * learnedBias;

  const adjRatio = hourlyRate / expectedRate;
  const absExcessRate = hourlyRate - expectedRate;

  const minRatioReq = isTrackedParty ? th.minRatio : Math.min(1.20, th.minRatio + 0.03);
  const minAbsRateReq = Math.max(0.06, Math.min(0.18, expectedRate * (isTrackedParty ? th.absFactor : th.absFactor + 0.02)));

  // Check single-cut BOL (covers 1x100, 2x50, 50+100, 2x100/1x200, 50+200, 100+200, 2x200)
  let isFullBol = (absExcessRate >= minAbsRateReq && adjRatio >= minRatioReq);
  if (isFullBol && ps && ps.samples >= 6 && adjRatio < 1.20) {
    const sigma = Math.max(0.020, Math.sqrt(ps.ratioVariance || 0.0005));
    const zScore = (adjRatio - 1) / sigma;
    if (zScore < 2.6) isFullBol = false;
  }

  if (isFullBol) {
    const boostPct = Math.round((adjRatio - 1) * 100);
    return {
      bol: mapBoostToBolTier(boostPct, adjRatio),
      adjRatio,
      expectedRate
    };
  }

  // Check Partial / Single 30m BOL 50% (+6.5% to +11% across 2 consecutive cuts!)
  const prevEx = model && model.lastExcess ? model.lastExcess[playerKey] : null;
  if (isTrackedParty && prevEx && prevEx.cutId !== cutId && cutDateMs && prevEx.ts) {
    const hoursBetween = (cutDateMs - prevEx.ts) / 3600000;
    if (hoursBetween >= 0.4 && hoursBetween <= 2.3) {
      const currExPct = adjRatio - 1;
      const prevExPct = (prevEx.adjRatio || 1) - 1;
      if (currExPct >= 0.065 && prevExPct >= 0.065 && absExcessRate >= 0.05 && (currExPct + prevExPct) >= (minRatioReq - 1) * 1.15) {
        const boostPct = Math.round(currExPct * 100);
        const pctStr = `+${boostPct}%`;
        return {
          bol: {
            tier: pctStr,
            shortTag: `💠${pctStr}`,
            colorKey: 'CYAN',
            boostPct,
            sheetLabel: pctStr,
            discordTag: `**[💠 ${pctStr}]**`,
            ratio: Number(adjRatio.toFixed(2)),
            isPartial: true
          },
          adjRatio,
          expectedRate
        };
      }
    }
  }

  return { bol: null, adjRatio, expectedRate };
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

// --- BUILD LOCAL ANALYTICS (Precision Engine v2) ---
function computeLocalDashboardState(topPlayers, prevSnap, prevPrevSnap, currCutTime, currClassCutTimes, bolModel) {
  const partySet = new Set(FIXED_PARTY.map(n => n.toLowerCase()));
  const rivalSet = new Set(PARTY_RIVAL.map(n => n.toLowerCase()));
  const p3Set = new Set(PARTY_3.map(n => n.toLowerCase()));
  const p4Set = new Set(PARTY_4.map(n => n.toLowerCase()));
  const p5Set = new Set(PARTY_5.map(n => n.toLowerCase()));

  const currCutDate = parseWebCutDate(currCutTime, new Date().toISOString());
  const currCutDateMs = currCutDate ? currCutDate.getTime() : Date.now();

  const globalGapHours = prevSnap
    ? Math.max(0.2, getCutGapHours(prevSnap, { webUpdateTime: currCutTime, timestamp: new Date().toISOString() }))
    : 1.0;

  const prevGlobalGapHours = (prevSnap && prevPrevSnap)
    ? Math.max(0.2, getCutGapHours(prevPrevSnap, prevSnap))
    : null;

  const enriched = topPlayers.map((p, idx) => {
    const k = p.name.toLowerCase();
    const prevP = prevSnap && prevSnap.players ? prevSnap.players[k] : null;
    const prevPrevP = prevPrevSnap && prevPrevSnap.players ? prevPrevSnap.players[k] : null;
    const cat = p.category || (prevP && prevP.category) || null;

    const exactGapHours = getExactClassGapHours(cat, prevSnap, currClassCutTimes, currCutTime, globalGapHours);
    const exactMinutes = exactGapHours > 0 ? Math.round(exactGapHours * 60) : 0;
    const isStaleClass = Boolean(prevSnap && exactGapHours === 0);

    const lastDeltaExp = prevP ? Number(((p.score - prevP.score) * 100).toFixed(2)) : 0;
    const hourlyRate = (prevP && exactGapHours > 0) ? Number((lastDeltaExp / exactGapHours).toFixed(2)) : 0;

    let prevHourlyRate = null;
    if (prevP && prevPrevP && prevGlobalGapHours && prevGlobalGapHours <= 2.5) {
      const prevExactGap = getExactClassGapHours(cat, prevPrevSnap, prevSnap.classCutTimes || null, prevSnap.webUpdateTime, prevGlobalGapHours);
      if (prevExactGap > 0.2) {
        const prevDelta = Number(((prevP.score - prevPrevP.score) * 100).toFixed(2));
        prevHourlyRate = Number((prevDelta / prevExactGap).toFixed(2));
      }
    }

    let droppedSharply = false;
    if (prevP && !isStaleClass && lastDeltaExp <= 0.001 && p.totalLevel < 1800) {
      droppedSharply = true;
    } else if (prevHourlyRate !== null && prevHourlyRate > 0.25 && exactGapHours > 0 && exactGapHours <= 2.5) {
      if (((hourlyRate - prevHourlyRate) / prevHourlyRate) <= -0.25) {
        droppedSharply = true;
      }
    }

    return {
      ...p,
      category: cat || '-',
      classCutTime: (currClassCutTimes && cat && currClassCutTimes[cat]) || currCutTime,
      raceRank: p.raceRank || (idx + 1),
      isParty: partySet.has(k),
      isRival: rivalSet.has(k),
      isParty3: p3Set.has(k),
      isParty4: p4Set.has(k),
      isParty5: p5Set.has(k),
      partyId: getPartyIdForPlayer(k),
      lastDeltaExp,
      hourlyRate,
      prevHourlyRate,
      exactGapHours,
      exactMinutes,
      isStaleClass,
      droppedSharply,
      _cutId: currCutTime
    };
  });

  // Compute current & previous Base Delta, Exact Hourly Rate (%/h), and Median Level per party
  const partyBaseDeltaCurr = {};
  const partyBaseRateCurr = {};
  const partyNormRateCurr = {};
  const partyMedLevelCurr = {};
  const partyBaseRatePrev = {};
  const partyBaseDeltaPrev = {};

  // Pass 1: Cluster-based unboosted baseline per party (immune to 1 DC and 3/5 BOL!)
  for (const grp of TRACKED_PARTIES) {
    const members = enriched.filter(p => p.partyId === grp.id && !p.isStaleClass);
    const currBaseDelta = computeGroupBaseline(members.map(p => p.lastDeltaExp)) || 0;
    const currBaseRate = computeGroupBaseline(members.map(p => p.hourlyRate)) || 0;
    const medLvl = computeMedian(members.map(p => p.totalLevel)) || REF_LEVEL;

    partyBaseDeltaCurr[grp.id] = currBaseDelta;
    partyBaseRateCurr[grp.id] = currBaseRate;
    partyMedLevelCurr[grp.id] = medLvl;
    if (currBaseRate > 0.10) {
      partyNormRateCurr[grp.id] = levelAdjustRate(currBaseRate, medLvl, REF_LEVEL);
    }

    let prevRate = null;
    let prevDelta = null;
    if (prevSnap && prevPrevSnap && prevSnap.players && prevPrevSnap.players && prevGlobalGapHours && prevGlobalGapHours <= 2.5) {
      const prevRates = [];
      const prevDeltas = [];
      for (const m of grp.members) {
        const k = m.toLowerCase();
        const pCurr = prevSnap.players[k];
        const pPrev = prevPrevSnap.players[k];
        if (pCurr && pPrev) {
          const pGap = getExactClassGapHours(pCurr.category, prevPrevSnap, prevSnap.classCutTimes || null, prevSnap.webUpdateTime, prevGlobalGapHours);
          if (pGap >= 0.25 && pGap <= 2.5) {
            const d = Number(((pCurr.score - pPrev.score) * 100).toFixed(2));
            if (d > 0.10) {
              prevDeltas.push(d);
              prevRates.push(d / pGap);
            }
          }
        }
      }
      prevRate = computeGroupBaseline(prevRates);
      prevDelta = computeGroupBaseline(prevDeltas);
    }
    partyBaseRatePrev[grp.id] = prevRate;
    partyBaseDeltaPrev[grp.id] = prevDelta;
  }

  // Server-wide UNBOOSTED floor across the 5 parties (cluster-based so even 3/5 parties popping BOL won't inflate it!)
  const activeNormRates = Object.values(partyNormRateCurr);
  const serverFloorNormRate = computeGroupBaseline(activeNormRates) || computeMedian(activeNormRates) || 0;

  // Pass 2: Re-check each party with `serverFloorNormRate` to catch 4/5 BOL (when 1 member stayed unboosted at server floor!)
  if (serverFloorNormRate > 0.10) {
    for (const grp of TRACKED_PARTIES) {
      const members = enriched.filter(p => p.partyId === grp.id && !p.isStaleClass);
      const medLvl = partyMedLevelCurr[grp.id] || REF_LEVEL;
      const partyLevelFloorRate = levelAdjustRate(serverFloorNormRate, REF_LEVEL, medLvl);
      const refinedRate = computeGroupBaseline(members.map(p => p.hourlyRate), partyLevelFloorRate) || 0;
      const refinedDelta = computeGroupBaseline(members.map(p => p.lastDeltaExp), partyLevelFloorRate * globalGapHours) || 0;
      if (refinedRate > 0.10 && refinedRate < partyBaseRateCurr[grp.id]) {
        partyBaseRateCurr[grp.id] = refinedRate;
        partyBaseDeltaCurr[grp.id] = refinedDelta;
        partyNormRateCurr[grp.id] = levelAdjustRate(refinedRate, medLvl, REF_LEVEL);
      }
    }
  }

  // Detect 5/5 full-party BOL (when ALL 5 members of one party popped BOL together while other parties stayed at floor)
  const massBolDeinflatedRate = {};
  if (activeNormRates.length >= 3 && serverFloorNormRate > 0.10 && bolModel && bolModel.parties) {
    for (const grp of TRACKED_PARTIES) {
      const learnedP = bolModel.parties[grp.id];
      const currNorm = partyNormRateCurr[grp.id];
      if (learnedP && learnedP.samples >= 5 && currNorm) {
        const currRelPace = currNorm / serverFloorNormRate;
        if (currRelPace / learnedP.relPace >= 1.14) {
          const deinfNorm = serverFloorNormRate * learnedP.relPace;
          massBolDeinflatedRate[grp.id] = Number(levelAdjustRate(deinfNorm, REF_LEVEL, partyMedLevelCurr[grp.id]).toFixed(2));
        }
      }
    }
  }

  // Classify BOL for every player using Precision Engine v3 (30m mixed-BOL scale!)
  enriched.forEach(p => {
    const k = p.name.toLowerCase();
    const isTracked = Boolean(p.partyId);
    const refRate = isTracked
      ? partyBaseRateCurr[p.partyId]
      : levelAdjustRate(serverFloorNormRate, REF_LEVEL, p.totalLevel || REF_LEVEL);
    const refLvl = isTracked ? partyMedLevelCurr[p.partyId] : (p.totalLevel || REF_LEVEL);
    const deinf = isTracked ? (massBolDeinflatedRate[p.partyId] || null) : null;

    const res = classifyBolAdaptive({
      hourlyRate: p.hourlyRate,
      deltaExp: p.lastDeltaExp,
      refBaseRate: refRate,
      refLevel: refLvl,
      playerLevel: p.totalLevel,
      playerKey: k,
      isTrackedParty: isTracked,
      gapHours: p.exactGapHours,
      cutId: currCutTime,
      cutDateMs: currCutDateMs,
      model: bolModel,
      massBolDeinflatedRate: deinf
    });

    p.activeBol = res.bol;
    p.modelAdjRatio = Number((res.adjRatio || 1).toFixed(3));
    p.partyBaseRate = Number((refRate || 0).toFixed(2));
  });

  // Compute 24h BOL counts (including current cut!)
  const bol24h = computeBol24hCounts(bolModel, currCutDateMs, enriched);
  enriched.forEach(p => {
    p.bol24hCount = bol24h.byPlayer[p.name.toLowerCase()] || 0;
  });

  // --- PARTY COMPARISON USING ADAPTIVE LEARNED BASE EXP & PER-PARTY VOLATILITY (v4) ---
  const rawPartyPctChanges = [];
  const rawComparisons = TRACKED_PARTIES.map(grp => {
    const currBase = partyBaseDeltaCurr[grp.id] || 0;
    const currRate = partyBaseRateCurr[grp.id] || 0;
    const medLvl = partyMedLevelCurr[grp.id] || REF_LEVEL;

    const baseProfile = getLearnedPartyBaseProfile(bolModel, grp.id, medLvl);
    let refRate = (baseProfile.baseSamples >= 2 && baseProfile.expectedRate) ? baseProfile.expectedRate : null;
    let prevRate = partyBaseRatePrev[grp.id];
    let prevBase = partyBaseDeltaPrev[grp.id];

    if (prevRate === null && bolModel && bolModel.parties && bolModel.parties[grp.id] && bolModel.parties[grp.id].lastRate) {
      prevRate = bolModel.parties[grp.id].lastRate;
      prevBase = bolModel.parties[grp.id].lastDelta || prevRate;
    }
    if (refRate === null) {
      refRate = prevRate;
    }

    let pctChange = null;
    if (prevSnap && currRate <= 0.01) {
      pctChange = -100;
    } else if (refRate && refRate > 0.05 && globalGapHours <= 2.5) {
      pctChange = Math.round(((currRate - refRate) / refRate) * 100);
      rawPartyPctChanges.push(pctChange);
    }

    return {
      id: grp.id,
      label: grp.label,
      shortLabel: grp.shortLabel,
      emoji: grp.emoji,
      currBase,
      currRate,
      prevBase,
      prevRate: refRate,
      warnPct: baseProfile.warnPct,
      severePct: baseProfile.severePct,
      sigmaPct: baseProfile.sigmaPct,
      pctChange,
      massBolDetected: Boolean(massBolDeinflatedRate[grp.id]),
      bol24h: bol24h.byParty[grp.id] || 0
    };
  });

  // Detect Global Server EXP Event / Regime Shift (e.g. Normal <-> VIP <-> Happy Hour affecting >= 3 parties together)
  const serverTrendPct = rawPartyPctChanges.length >= 3 ? Math.round(computeMedian(rawPartyPctChanges)) : 0;
  const dropsCount = rawPartyPctChanges.filter(v => v <= -14).length;
  const surgesCount = rawPartyPctChanges.filter(v => v >= 14).length;
  let globalEvent = null; // 'drop' | 'surge' | null
  if (serverTrendPct <= -16 && dropsCount >= 3) globalEvent = 'drop';
  else if (serverTrendPct >= 16 && surgesCount >= 3) globalEvent = 'surge';

  // Adaptive per-party volatility thresholds: catches sustained crashes & slow bleed while ignoring natural spot jitter!
  const partyComparisons = rawComparisons.map(pc => {
    let status = 'neutral';
    let labelSuffix = 'sin ref.';
    const relVsServer = pc.pctChange !== null ? (pc.pctChange - serverTrendPct) : 0;
    const warnThr = pc.warnPct || -12;
    const severeThr = pc.severePct || -20;

    if (prevSnap && pc.currRate <= 0.01) {
      status = 'severe';
      labelSuffix = 'CAÍDA 0%!';
    } else if (pc.pctChange !== null) {
      if (globalEvent === 'drop') {
        if (relVsServer <= -15) { status = 'severe'; labelSuffix = `${pc.pctChange}% CAÍDA!`; }
        else if (relVsServer <= -10) { status = 'warn'; labelSuffix = `${pc.pctChange}% bajó`; }
        else { status = 'event_drop'; labelSuffix = `${pc.pctChange}% evento`; }
      } else if (globalEvent === 'surge') {
        if (relVsServer <= -18) { status = 'severe'; labelSuffix = `${pc.pctChange}% rezago!`; }
        else if (relVsServer <= -12) { status = 'warn'; labelSuffix = `${pc.pctChange}% bajo`; }
        else { status = 'surge'; labelSuffix = `+${pc.pctChange}% evento`; }
      } else {
        if (pc.pctChange <= severeThr) { status = 'severe'; labelSuffix = `${pc.pctChange}% CAÍDA!`; }
        else if (pc.pctChange <= warnThr) { status = 'warn'; labelSuffix = `${pc.pctChange}% bajó`; }
        else if (pc.pctChange >= 12) { status = 'surge'; labelSuffix = `+${pc.pctChange}%${pc.massBolDetected ? ' BOL' : ' subió'}`; }
        else { status = 'ok'; labelSuffix = `${pc.pctChange >= 0 ? '+' : ''}${pc.pctChange}% ok`; }
      }
    }

    return { ...pc, relVsServer, status, labelSuffix };
  });

  const partyMembers = enriched.filter(p => p.isParty).sort((a, b) => b.score - a.score);
  const competitors = enriched.filter(p => p.isRival).sort((a, b) => b.score - a.score);

  // 5th vs 5th ("Cola de Party"): lowest-EXP member of Mi Party vs lowest-EXP member of Party Rival
  let tailComparison = null;
  if (partyMembers.length > 0 && competitors.length > 0) {
    const myTail = partyMembers[partyMembers.length - 1];
    const rivalTail = competitors[competitors.length - 1];
    const gapExpPct = Number(((myTail.score - rivalTail.score) * 100).toFixed(2));
    let gapChangePct = null;
    if (prevSnap && prevSnap.players) {
      const prevMyScores = FIXED_PARTY.map(n => prevSnap.players[n.toLowerCase()]).filter(Boolean).map(p => p.score);
      const prevRivalScores = PARTY_RIVAL.map(n => prevSnap.players[n.toLowerCase()]).filter(Boolean).map(p => p.score);
      if (prevMyScores.length > 0 && prevRivalScores.length > 0) {
        const prevGap = (Math.min(...prevMyScores) - Math.min(...prevRivalScores)) * 100;
        gapChangePct = Number((gapExpPct - prevGap).toFixed(2));
      }
    }
    tailComparison = {
      myTailName: myTail.name,
      myTailLvl: myTail.totalLevel,
      myTailExp: myTail.masterExp,
      rivalTailName: rivalTail.name,
      rivalTailLvl: rivalTail.totalLevel,
      rivalTailExp: rivalTail.masterExp,
      gapExpPct,
      gapChangePct
    };
  }

  // Detect real tactical alerts
  const alerts = [];
  if (prevSnap && prevSnap.players) {
    for (const pc of partyComparisons) {
      if (pc.id === 'myParty' && pc.status === 'severe' && pc.prevRate) {
        alerts.push(`🔴 **CAÍDA REAL en Mi Party:** Ritmo cayó de \`${pc.prevRate.toFixed(2)}%/h\` a \`${pc.currRate.toFixed(2)}%/h\` (**${pc.pctChange}%**). ¡Revisar spot/buffs!`);
      } else if (pc.id !== 'myParty' && pc.status === 'severe' && pc.prevRate && pc.pctChange <= -20) {
        alerts.push(`📉 **${pc.label}** sufrió caída real (**${pc.pctChange}%**): \`${pc.prevRate.toFixed(2)}%/h\` → \`${pc.currRate.toFixed(2)}%/h\`.`);
      }
    }

    for (const pm of partyMembers) {
      const prevM = prevSnap.players[pm.name.toLowerCase()];
      if (!prevM) continue;
      if (pm.totalLevel > prevM.totalLevel) {
        alerts.push(`🎉 **${pm.name}** subió a **Nivel ${pm.totalLevel}** (${pm.masterExp.toFixed(2)}%)!`);
      }
      if (!pm.isStaleClass && pm.lastDeltaExp <= 0.001 && pm.totalLevel < 1800) {
        alerts.push(`⚠️ **${pm.name}** ganó \`0.00%\` en este corte (Lvl ${pm.totalLevel} - ${pm.masterExp.toFixed(2)}%). ¡Verificar spot/DC!`);
      }
    }

    for (const r of enriched.slice(0, 50)) {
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
    tailComparison,
    bol24h,
    globalEvent,
    serverTrendPct,
    gapHours: globalGapHours,
    gapMinutes: Math.round(globalGapHours * 60),
    currCutDateMs,
    alerts
  };
}

// --- BUILD COLOR-CODED ANSI PARTY PERFORMANCE PANEL (VS LEARNED BASE + GLOBAL EVENT FILTER) ---
function buildPartyComparisonAnsiBlock(dash) {
  const lines = [
    'PARTY     |CORTE | %/h  | VS BASE',
    '--------------------------------------'
  ];

  for (const pc of (dash.partyComparisons || [])) {
    const baseStr = `+${pc.currBase.toFixed(2)}%`.padStart(6, ' ');
    const rateStr = `${pc.currRate.toFixed(2)}/h`.padStart(6, ' ');
    let icon = '⚪';
    let color = ANSI.GRAY;

    if (pc.status === 'severe') { icon = '🔴'; color = ANSI.RED; }
    else if (pc.status === 'warn') { icon = '🟡'; color = ANSI.YELLOW; }
    else if (pc.status === 'surge') { icon = '🔵'; color = ANSI.CYAN; }
    else if (pc.status === 'ok') { icon = '🟢'; color = ANSI.GREEN; }
    else if (pc.status === 'event_drop') { icon = '⚪'; color = ANSI.GRAY; }

    lines.push(`${icon} ${color}${pc.shortLabel}${ANSI.RESET}|${color}${baseStr}${ANSI.RESET}|${color}${rateStr}${ANSI.RESET}|${color}${pc.labelSuffix}${ANSI.RESET}`);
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
    const bolRaw = p.activeBol ? p.activeBol.shortTag : ' -  ';

    let dl = dlRaw;
    let bol = bolRaw;
    if (useAnsi) {
      if (p.droppedSharply) {
        dl = `${ANSI.RED}${dlRaw}${ANSI.RESET}`;
      }
      if (p.activeBol) {
        const bCol = ANSI[p.activeBol.colorKey] || ANSI.CYAN;
        bol = `${bCol}${bolRaw}${ANSI.RESET}`;
      }
    }
    return `${tag}${rk} ${nm}|${lv}|${ex}|${dl}|${bol}`;
  }).join('\n');

  const ansiBlock = '```ansi\n' + header + buildRows(true) + '\n```';
  if (ansiBlock.length <= 1018) {
    return ansiBlock;
  }
  return '```text\n' + header + buildRows(false) + '\n```';
}

function buildDiscordReportPayload(dash, officialCut, bolModel) {
  const alerts = dash.alerts || [];
  const avgScore = dash.partyMembers.reduce((acc, m) => acc + (m.score || 0), 0) / Math.max(1, dash.partyMembers.length);
  const avgLvl = Math.floor(avgScore);
  const avgExp = ((avgScore - avgLvl) * 100).toFixed(2);

  const partyLines = dash.partyMembers.map(p => {
    const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : `(\`0.00%\`)`;
    const bolTag = p.activeBol ? ` ${p.activeBol.discordTag}` : '';
    const dropTag = (p.droppedSharply && p.lastDeltaExp > 0) ? ' 🔻' : '';
    const b24 = p.bol24hCount > 0 ? ` · \`${p.bol24hCount}x/24h\`` : '';
    return `• **#${p.raceRank} ${p.name}** — Lvl **${p.totalLevel}** | Exp: **${(p.masterExp || 0).toFixed(2)}%** ${delta}${dropTag}${bolTag}${b24}`;
  });

  const topRivals = dash.competitors.slice(0, 5).map(p => {
    const delta = p.lastDeltaExp > 0 ? `(\`+${p.lastDeltaExp.toFixed(2)}%\`)` : `(\`0.00%\`)`;
    const bolTag = p.activeBol ? ` ${p.activeBol.discordTag}` : '';
    const dropTag = (p.droppedSharply && p.lastDeltaExp > 0) ? ' 🔻' : '';
    const b24 = p.bol24hCount > 0 ? ` · \`${p.bol24hCount}x/24h\`` : '';
    return `• **#${p.raceRank} ${p.name}** — Lvl **${p.totalLevel}** | Exp: **${p.masterExp.toFixed(2)}%** ${delta}${dropTag}${bolTag}${b24}`;
  });

  const partyComparisonBlock = buildPartyComparisonAnsiBlock(dash);

  let extraBanner = '';
  if (dash.globalEvent === 'drop') {
    extraBanner += `\n📉 *Fin de Evento EXP / Bajón global del servidor (${dash.serverTrendPct}% promedio)*`;
  } else if (dash.globalEvent === 'surge') {
    extraBanner += `\n⚡ *Evento EXP / Subida global del servidor (+${dash.serverTrendPct}% promedio)*`;
  }

  // 5th vs 5th ("Cola de Party"): lowest-EXP member of Mi Party vs lowest-EXP member of Party Rival
  if (dash.tailComparison) {
    const tc = dash.tailComparison;
    const isAhead = tc.gapExpPct >= 0;
    const absGap = Math.abs(tc.gapExpPct);
    const sign = isAhead ? '+' : '-';
    const gapText = absGap >= 100
      ? `${sign}${Math.floor(absGap / 100)} Lvl ${(absGap % 100).toFixed(2)}% (${sign}${absGap.toFixed(2)}%)`
      : `${sign}${absGap.toFixed(2)}%`;
    let deltaNote = '';
    if (tc.gapChangePct !== null && Math.abs(tc.gapChangePct) >= 0.01) {
      const arrow = tc.gapChangePct > 0 ? '▲ +' : '▼ ';
      deltaNote = ` (\`${arrow}${tc.gapChangePct.toFixed(2)}%\` corte)`;
    }
    const statusIcon = isAhead ? '🟢' : '🔴';
    const statusWord = isAhead ? 'ventaja' : 'atrás';
    extraBanner += `\n🏁 **Cola de Party (5.º vs 5.º):** **${tc.myTailName}** vs **${tc.rivalTailName}** → ${statusIcon} **${gapText}** ${statusWord}${deltaNote}`;
  }

  const top50 = (dash.leaderboard || []).slice(0, 50);
  const top1to15Block = buildTopTableBlock(top50.slice(0, 15));
  const top16to30Block = top50.length > 15 ? buildTopTableBlock(top50.slice(15, 30)) : null;
  const top31to40Block = top50.length > 30 ? buildTopTableBlock(top50.slice(30, 40)) : null;
  const top41to50Block = top50.length > 40 ? buildTopTableBlock(top50.slice(40, 50)) : null;

  const fields = [
    { name: '🛡️ Mi Party (5 Integrantes)', value: partyLines.join('\n') || 'Sin datos' },
    { name: '⚔️ Rivales Directos Cercanos', value: topRivals.join('\n') || 'Sin datos' },
    { name: '🏆 Tabla Top 50 de la Carrera (#1–#15) (🛡️=Party | ⚔️=Rival)', value: top1to15Block }
  ];

  if (top16to30Block) {
    fields.push({ name: '🏆 Continuación Top 50 (#16–#30)', value: top16to30Block });
  }
  if (top31to40Block) {
    fields.push({ name: '🏆 Continuación Top 50 (#31–#40)', value: top31to40Block });
  }
  if (top41to50Block) {
    fields.push({ name: '🏆 Continuación Top 50 (#41–#50)', value: top41to50Block });
  }

  if (alerts.length > 0) {
    fields.push({ name: '🔔 Alertas Tácticas del Corte', value: alerts.slice(0, 8).join('\n') });
  }

  const myPartySevere = (dash.partyComparisons || []).some(pc => pc.id === 'myParty' && pc.status === 'severe');
  const anyPartySevere = (dash.partyComparisons || []).some(pc => pc.status === 'severe');
  const embedColor = myPartySevere ? 0xef4444 : ((alerts.length > 0 || anyPartySevere) ? 0xf59e0b : 0x10b981);

  const cutsLearned = (bolModel && bolModel.cutsLearned) || 0;
  const thrPct = Math.round((((bolModel && bolModel.calibratedThresholds && bolModel.calibratedThresholds.minRatio) || 1.125) - 1) * 100);
  const baseSigma = (bolModel && bolModel.calibratedThresholds && bolModel.calibratedThresholds.avgBaseSigmaPct) || 5.5;
  const windowStr = dash.gapMinutes > 0 && dash.gapMinutes < 600 ? ` • ⏱️ **${dash.gapMinutes} min**` : '';

  return {
    username: 'MU Race Command Center',
    embeds: [{
      title: `🔥 Reporte Táctico de Carrera — Rumbo a Nivel 1800`,
      color: embedColor,
      description: `Corte Oficial Web: **\`${officialCut}\`**${windowStr} • Promedio Party: **Lvl ${avgLvl} (${avgExp}%)**\n${partyComparisonBlock}${extraBanner}`,
      fields,
      footer: { text: `Mu Race Command Center • 100% Autónomo • 🧠 Auto-Aprendizaje: ${cutsLearned} cortes (BOL +${thrPct}% | Base ±${baseSigma}%)` },
      timestamp: new Date().toISOString()
    }]
  };
}

// --- LOCAL CSV AUDIT LOG + SHARED GOOGLE SHEET PUSH ---
function buildAuditExportData(dash, officialCut, bolModel) {
  const nowIso = new Date().toISOString();
  const statusByParty = {};
  const pcMap = {};
  for (const pc of (dash.partyComparisons || [])) {
    statusByParty[pc.id] = pc.labelSuffix || pc.status;
    pcMap[pc.id] = pc;
  }

  const included = new Map();
  for (const p of (dash.leaderboard || []).slice(0, 50)) {
    included.set(p.name.toLowerCase(), p);
  }
  for (const p of (dash.leaderboard || [])) {
    if (p.partyId && !included.has(p.name.toLowerCase())) {
      included.set(p.name.toLowerCase(), p);
    }
  }
  const rowsList = Array.from(included.values()).sort((a, b) => a.raceRank - b.raceRank);

  const detailRows = rowsList.map(p => [
    nowIso,
    officialCut,
    p.classCutTime || officialCut,
    p.exactMinutes || dash.gapMinutes || 60,
    p.raceRank,
    p.name,
    p.category || '-',
    getPartyLabel(p.partyId),
    p.totalLevel,
    Number((p.masterExp || 0).toFixed(2)),
    Number((p.lastDeltaExp || 0).toFixed(2)),
    Number((p.hourlyRate || 0).toFixed(2)),
    Number((p.partyBaseRate || 0).toFixed(2)),
    Number((p.modelAdjRatio || 1).toFixed(3)),
    p.activeBol ? (p.activeBol.sheetLabel || p.activeBol.tier) : '-',
    p.bol24hCount || 0,
    p.partyId ? (statusByParty[p.partyId] || '-') : '-'
  ]);

  const liveTop30Rows = (dash.leaderboard || []).slice(0, 50).map(p => [
    p.raceRank,
    p.name,
    p.category || '-',
    getPartyLabel(p.partyId),
    p.totalLevel,
    Number((p.masterExp || 0).toFixed(2)),
    Number((p.lastDeltaExp || 0).toFixed(2)),
    Number((p.hourlyRate || 0).toFixed(2)),
    Number((p.partyBaseRate || 0).toFixed(2)),
    Number((p.modelAdjRatio || 1).toFixed(3)),
    p.activeBol ? (p.activeBol.sheetLabel || p.activeBol.tier) : '-',
    p.bol24hCount || 0,
    p.exactMinutes || dash.gapMinutes || 60,
    officialCut
  ]);

  const getPcTriple = (id) => {
    const c = pcMap[id];
    if (!c) return [0, 0, ''];
    return [Number(c.currBase.toFixed(2)), Number(c.currRate.toFixed(2)), c.pctChange !== null ? c.pctChange : ''];
  };

  const thrPct = Math.round((((bolModel && bolModel.calibratedThresholds && bolModel.calibratedThresholds.minRatio) || 1.135) - 1) * 100);
  const partySummaryRow = [
    nowIso,
    officialCut,
    dash.gapMinutes || 60,
    ...getPcTriple('myParty'),
    ...getPcTriple('rival'),
    ...getPcTriple('party3'),
    ...getPcTriple('party4'),
    ...getPcTriple('party5'),
    dash.serverTrendPct || 0,
    dash.globalEvent || 'normal',
    thrPct,
    (bolModel && bolModel.cutsLearned) || 0
  ];

  return { officialCut, partySummaryRow, detailRows, liveTop30Rows };
}

function appendLocalCsvAudit(exportData) {
  try {
    const header = 'Fecha_ISO,Corte_Oficial,Corte_Raza,Min_Reales,Rank,Personaje,Raza,Party,Nivel,Exp%,Delta_Corte%,Tasa_Hora%/h,Base_Party%/h,Ratio_Modelo,BOL,BOL_24h,Estado_Party';
    if (!fs.existsSync(CSV_AUDIT_FILE)) {
      fs.writeFileSync(CSV_AUDIT_FILE, '\uFEFF' + header + '\n', 'utf8');
    } else {
      // Avoid duplicating the same cut if retrying Discord delivery
      const tail = fs.readFileSync(CSV_AUDIT_FILE, 'utf8').slice(-4096);
      if (tail.includes(`"${exportData.officialCut}"`) || tail.includes(`,${exportData.officialCut},`)) {
        return;
      }
    }
    const esc = (v) => {
      const s = String(v === null || v === undefined ? '' : v);
      return (s.includes(',') || s.includes('"') || s.includes('\n')) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csvLines = exportData.detailRows.map(row => row.map(esc).join(',')).join('\n') + '\n';
    fs.appendFileSync(CSV_AUDIT_FILE, csvLines, 'utf8');
  } catch (err) {
    log(`⚠️ Error escribiendo cuts-audit.csv: ${err.message}`);
  }
}

async function pushToGoogleSheets(exportData) {
  const cfg = loadSheetsConfig();
  if (!cfg) return;
  try {
    const res = await fetchWithTimeout(cfg.webhookUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: cfg.secret, ...exportData })
    }, 15000);
    const txt = await res.text().catch(() => '');
    let parsed = null;
    try { parsed = JSON.parse(txt); } catch (e) {}
    if (res.ok && parsed && parsed.ok) {
      log(`📊 Google Sheet sincronizado automáticamente (Corte ${exportData.officialCut}, ${exportData.detailRows.length} filas).`);
    } else if (txt.includes('accounts.google.com')) {
      log(`⚠️ Google Sheet bloqueado por permisos: en Apps Script cambia "Quién tiene acceso" a "Cualquier persona" (Anyone).`);
    } else {
      log(`⚠️ Google Sheet error HTTP ${res.status}: ${txt.slice(0, 140)}`);
    }
  } catch (err) {
    log(`⚠️ Error sincronizando Google Sheet: ${err.message}`);
  }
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

    if (REMOTE_SYNC_URL) {
      fetch(`${REMOTE_SYNC_URL.replace(/\/$/, '')}/api/rival-locations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': ADMIN_PIN },
        body: JSON.stringify({ adminPin: ADMIN_PIN, cutTime, locations })
      }).catch(() => {});
    }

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

  // 2. New cut detected on 'elf'! Fetch remaining 15 classes politely AND capture exact per-class timestamps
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

  // CRITICAL TIMESTAMP SYNC GUARD (12-minute max wait timeout so a stuck MTM class cache NEVER freezes reports)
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
    log(`⚠️ Pasaron 12 min y ${staleClasses.join(', ')} siguen rezagadas; publicando corte ${officialCut} de todas formas.`);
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

  // Deduplicate previous snapshots and find the previous TWO cuts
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

  // Compute Precision Analytics LOCALLY
  const dash = computeLocalDashboardState(top100AndClasses, prevSnap, prevPrevSnap, officialCut, classCutTimes, bolModel);

  // Persist snapshot locally in data/history.json (including per-class timestamps & category!)
  const alreadyNotified = (lastSentDiscordCut === officialCut) || (localHist.lastDiscordNotifiedCut === officialCut);
  const compact = {};
  top100AndClasses.forEach(p => {
    compact[p.name.toLowerCase()] = {
      name: p.name, category: p.category, totalLevel: p.totalLevel, masterLevel: p.masterLevel,
      masterExp: p.masterExp, score: p.score, raceRank: p.raceRank
    };
  });
  if (!localHist.snapshots.some(s => s.webUpdateTime === officialCut)) {
    localHist.snapshots.push({
      timestamp: new Date().toISOString(),
      webUpdateTime: officialCut,
      classCutTimes: { ...classCutTimes },
      players: compact
    });
  }
  localHist.latestPlayers = top100AndClasses;
  localHist.lastWebUpdate = officialCut;
  localHist.lastFetchAt = new Date().toISOString();
  saveLocalHistory(localHist);

  // Update BOL learning model, 24h BOL log, and partial-BOL excess memory for NEXT cut
  recordBolEvents(bolModel, officialCut, dash.currCutDateMs, dash.leaderboard);
  if (!bolModel.lastExcess) bolModel.lastExcess = {};
  for (const p of dash.leaderboard) {
    if (p.partyId && !p.isStaleClass) {
      bolModel.lastExcess[p.name.toLowerCase()] = {
        cutId: officialCut,
        ts: dash.currCutDateMs,
        adjRatio: p.modelAdjRatio || 1.0
      };
    }
  }
  if (prevSnap && prevSnap.players) {
    learnFromCut(bolModel, officialCut, prevSnap, compact, classCutTimes, dash.gapHours);
  }
  saveBolLearning(bolModel);

  // Export to local CSV audit backup AND shared Google Sheet (non-blocking if not configured)
  const exportData = buildAuditExportData(dash, officialCut, bolModel);
  appendLocalCsvAudit(exportData);
  await pushToGoogleSheets(exportData);

  // Optional best-effort push to Render (if REMOTE_SYNC_URL is set)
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
        if (discordRes.status === 400) break;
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
    learnFromCut(model, snaps[i].webUpdateTime, snaps[i - 1], snaps[i].players, snaps[i].classCutTimes || null, getCutGapHours(snaps[i - 1], snaps[i]));
  }

  const topPlayers = Object.values(currSnap.players)
    .sort((a, b) => (a.raceRank || 999) - (b.raceRank || 999));

  const dash = computeLocalDashboardState(topPlayers, prevSnap, prevPrevSnap, currSnap.webUpdateTime, currSnap.classCutTimes || null, model);
  const payload = buildDiscordReportPayload(dash, currSnap.webUpdateTime, model);
  const exportData = buildAuditExportData(dash, currSnap.webUpdateTime, model);
  const embed = payload.embeds[0];

  console.log('=== DRY-RUN VERIFICATION v2 (NO DISCORD / NO SHEETS SENT) ===');
  console.log('Cuts learned:', model.cutsLearned, '| Calibrated thresholds:', JSON.stringify(model.calibratedThresholds));
  console.log('Global event:', dash.globalEvent, '| Server trend:', dash.serverTrendPct + '%', '| Window:', dash.gapMinutes, 'min');
  console.log('Sheets export rows -> detail:', exportData.detailRows.length, '| liveTop30:', exportData.liveTop30Rows.length, '| partySummary cols:', exportData.partySummaryRow.length);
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
  console.log('\n--- PREVIEW PARTY ---\n' + embed.fields[0].value);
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
  log('🔄 MU Auto-Sync [PRECISION v2: BOL AUTO-APRENDIZAJE + %/h POR RAZA + TOP 50 + GOOGLE SHEETS] iniciado (cada ~3 min)...');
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
