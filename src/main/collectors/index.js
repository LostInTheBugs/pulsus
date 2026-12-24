'use strict';
// Agrégateur de collecteurs — chaque module a sa propre cadence de
// rafraîchissement, le snapshot fusionné est émis via un callback.

const os = require('os');
const si = require('systeminformation');
const logger = require('../logger');
const perfProfiles = require('../perf-profiles');
const cpu = require('./cpu');
const memory = require('./memory');
const disks = require('./disks');
const battery = require('./battery');
const network = require('./network');
const connectivity = require('./connectivity');
const sensors = require('./sensors');
const gpu = require('./gpu');
const llm = require('./llm');
const vms = require('./vms');

// Traces : logger central uniquement (async, filtré par logLevel, fichier
// unique userData, relayé au master en mode esclave). L'ancien dlog écrivait
// en SYNCHRONE (~9 appendFileSync/s bloquants) dans un chemin figé hors
// userData et ignorait le niveau de log — audit 2026.12 P2.

const FAST_MS = 2000;   // cpu, memory, network, gpu
const MEDIUM_MS = 10000; // disks, battery, sensors
const SLOW_MS = 60000;  // connectivity, llm

// Tier de chaque collecteur : la cadence effective est pilotée par le profil
// de performance (perf-profiles.js) via applyProfile(). Les intervalles
// ci-dessous sont ceux du profil 'normal' et servent de valeurs initiales.
const TIER = {
  cpu: 'fast', memory: 'fast', network: 'fast', gpu: 'fast',
  disks: 'medium', battery: 'medium', sensors: 'medium',
  // vms en tier slow (audit perf 2026.12) : la détection virtualisation est
  // chère (dockerAll ~2 s, PowerShell/WMIC sous Windows). Le module gère en
  // plus une cadence adaptative — medium si activité de virtualisation —
  // via res.nextMs (voir ADAPTIVE_*).
  connectivity: 'slow', llm: 'slow', vms: 'slow'
};

const MODULES = {
  cpu: { collector: cpu, interval: FAST_MS, last: 0, data: null, busy: false, seq: 0 },
  memory: { collector: memory, interval: FAST_MS, last: 0, data: null, busy: false, seq: 0 },
  network: { collector: network, interval: FAST_MS, last: 0, data: null, busy: false, seq: 0 },
  gpu: { collector: gpu, interval: FAST_MS, last: 0, data: null, busy: false, seq: 0 },
  disks: { collector: disks, interval: MEDIUM_MS, last: 0, data: null, busy: false, seq: 0 },
  battery: { collector: battery, interval: MEDIUM_MS, last: 0, data: null, busy: false, seq: 0 },
  sensors: { collector: sensors, interval: MEDIUM_MS, last: 0, data: null, busy: false, seq: 0 },
  connectivity: { collector: connectivity, interval: SLOW_MS, last: 0, data: null, busy: false, seq: 0 },
  llm: { collector: llm, interval: SLOW_MS, last: 0, data: null, busy: false, seq: 0 },
  vms: { collector: vms, interval: SLOW_MS, last: 0, data: null, busy: false, seq: 0 }
};
// Stats d'exécution par module (audit perf 2026.12 — « mesure du temps
// d'exécution de chaque collecteur » + backoff des collecteurs en échec) :
// lastMs = durée de la dernière exécution, avgMs = moyenne mobile (EWMA α=0.3),
// failStreak = échecs/timeouts consécutifs, runs = exécutions depuis le départ.
for (const m of Object.values(MODULES)) {
  m.lastMs = null;
  m.avgMs = null;
  m.failStreak = 0;
  m.runs = 0;
}

let osInfo = null;
let timer = null;
let onSnapshot = null;
let enabled = null;

const MODULE_TIMEOUT_MS = 8000;
// Après un timeout, la collecte tourne encore (une promesse ne s'annule pas).
// On ne relance pas le collecteur tant qu'elle n'est pas terminée, sinon les
// processus (PowerShell, docker…) s'empilent. Au-delà de ce délai, on la
// considère perdue et on réessaie.
const STUCK_MAX_MS = 60000;

// Backoff des collecteurs en échec (audit perf 2026.12 — « réduction
// automatique de la fréquence des collecteurs régulièrement en échec ») :
// 3 échecs consécutifs → cadence ×2, 6 → ×4, plafond BACKOFF_MAX_MS ;
// reset au premier succès. Pur — testable sans collecte.
const FAIL_THRESHOLD = 3;
const BACKOFF_MAX_MS = 300000; // 5 min : un collecteur en échec persistent ne
                               // doit jamais tomber sous 1 exéc / 5 min

// Cadence adaptative par technologie (audit perf 2026.12) : un collecteur
// peut proposer sa prochaine échéance via `nextMs` dans son payload — vms
// passe en medium si activité de virtualisation (conteneurs/VM actives),
// slow sinon. Borné pour ne jamais dévier excessivement du profil ; le
// backoff des échecs se applique par-dessus. Pur calcul — testable.
const ADAPTIVE_MIN_MS = 1000;
const ADAPTIVE_MAX_MS = 3600000; // 1 h

function backoffFactor(failStreak) {
  if (failStreak < FAIL_THRESHOLD) return 1;
  return 2 ** Math.min(Math.floor(failStreak / FAIL_THRESHOLD), 2);
}

function effectiveInterval(m) {
  const base = m.adaptiveMs || m.interval;
  return Math.min(base * backoffFactor(m.failStreak || 0), BACKOFF_MAX_MS);
}

// Met à jour les stats après une exécution (ok = collecteur réussi, timeout
// ou erreur compris comme échec). Pur — testable.
function recordRun(m, durMs, ok) {
  m.runs = (m.runs || 0) + 1;
  m.lastMs = durMs;
  m.avgMs = m.avgMs == null ? durMs : Math.round(m.avgMs * 0.7 + durMs * 0.3);
  const name = (m.collector && m.collector.name) || 'module';
  if (ok) {
    if (m.failStreak > 0) logger.debug('collectors', name, '→ succès, backoff reset');
    m.failStreak = 0;
  } else {
    m.failStreak = (m.failStreak || 0) + 1;
    if (backoffFactor(m.failStreak) !== backoffFactor(m.failStreak - 1)) {
      logger.warn('collectors', `${name} : ${m.failStreak} échecs consécutifs — cadence ×${backoffFactor(m.failStreak)} (backoff)`);
    }
  }
}

function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function staticInfo() {
  if (!osInfo) osInfo = await si.osInfo();
  return osInfo;
}

async function tick(force) {
  const now = Date.now();
  await Promise.allSettled(Object.values(MODULES).map(async m => {
    if (!enabled[m.collector.name]) { m.data = null; return; }
    // Jamais deux exécutions simultanées d'un même collecteur : le tick tourne
    // chaque seconde alors qu'un collecteur peut mettre jusqu'à 8 s — sans cette
    // garde, la réponse lente (ancienne) écrasait la réponse rapide (récente).
    if (m.busy) return;
    if (m.pending && now < m.pendingUntil) return; // collecte expirée toujours en vol
    // `force` : rafraîchissement manuel (IPC sysinfo:refresh) — « actualisation
    // manuelle → immédiate », la garde de cadence est ignorée.
    if (!force && now - m.last < effectiveInterval(m)) return;
    m.last = now;
    m.busy = true;
    const mySeq = ++m.seq; // seule l'exécution la plus récente peut écrire son résultat
    const startedAt = Date.now(); // horodatage individuel de la mesure
    let run = null;
    let settled = false;
    try {
      run = Promise.resolve(m.collector.collect());
      const done = () => { settled = true; if (m.pending === run) m.pending = null; };
      run.then(done, done);
      const res = await withTimeout(run, MODULE_TIMEOUT_MS);
      const durMs = Date.now() - startedAt; // coût réel de la collecte (audit perf 2026.12)
      recordRun(m, durMs, !!(res && res.ok));
      // Cadence adaptative : le collecteur peut proposer sa prochaine échéance
      // (res.nextMs). Absente/invalide/échec → retour à la cadence du tier.
      m.adaptiveMs = (res && res.ok && typeof res.nextMs === 'number' && res.nextMs >= ADAPTIVE_MIN_MS)
        ? Math.min(res.nextMs, ADAPTIVE_MAX_MS)
        : null;
      if (mySeq !== m.seq) return; // réponse périmée (une exécution plus récente a démarré) : écartée
      m.data = (res && res.ok)
        ? { at: startedAt, durationMs: durMs, ...res }
        : { at: startedAt, durationMs: durMs, ok: false, error: res ? res.error : 'unknown' };
      logger.debug('collectors', 'module', m.collector.name, '→', m.data.ok ? 'OK' : 'ERR ' + m.data.error, `(${durMs}ms)`);
    } catch (e) {
      if (run && !settled) { m.pending = run; m.pendingUntil = Date.now() + STUCK_MAX_MS; }
      const durMs = Date.now() - startedAt; // timeout compris : la collecte a coûté durMs
      recordRun(m, durMs, false);
      if (mySeq !== m.seq) return;
      m.data = { at: startedAt, durationMs: durMs, ok: false, error: String(e.message || e) };
      logger.debug('collectors', 'module', m.collector.name, '→ TIMEOUT/ERR', String(e.message || e), `(${durMs}ms)`);
    } finally {
      m.busy = false;
    }
  }));
  logger.debug('collectors', 'tick: all modules settled');
  // `info` et non `os` : le require('os') du module doit rester visible ici.
  const info = await withTimeout(staticInfo(), 5000).catch(() => ({}));
  const snapshot = {
    timestamp: Date.now(),
    host: {
      hostname: info.hostname || os.hostname(),
      platform: info.platform || process.platform,
      distro: info.distro || null,
      release: info.release || null,
      arch: info.arch || process.arch,
      kernel: info.kernel || null,
      // Uptime de la MACHINE (os.uptime), pas du process Electron :
      // process.uptime() repartait de zéro à chaque relancement de l'app —
      // le widget affichait « up 0h00 » alors que la machine tournait depuis
      // des jours (audit 2026.12 P2).
      uptime: Math.floor(os.uptime())
    },
    modules: {}
  };
  for (const [name, m] of Object.entries(MODULES)) snapshot.modules[name] = m.data;
  logger.debug('collectors', 'tick: snapshot built, onSnapshot set =', !!onSnapshot);
  if (onSnapshot) onSnapshot(snapshot);
  return snapshot;
}

function start(cb, enabledModules) {
  logger.debug('collectors', 'start called');
  onSnapshot = cb;
  enabled = enabledModules;
  tick();
  timer = setInterval(tick, 1000); // tick chaque seconde, chaque module filtre sa cadence
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

function setEnabled(modules) { enabled = modules; }

// Applique un profil de cadence (audit perf 2026.12) : recalcule l'intervalle
// de chaque module selon son tier. Pur calcul — n'affecte ni les
// communications ni le timer (le tick 1 s filtre déjà par m.interval), donc
// applicable à chaud sans redémarrer quoi que ce soit.
function applyProfile(profile, customIntervals, opts) {
  const sec = perfProfiles.resolve(profile, customIntervals);
  const o = opts && typeof opts === 'object' ? opts : {};
  for (const [name, m] of Object.entries(MODULES)) {
    const tier = TIER[name];
    if (tier && sec[tier]) m.interval = sec[tier] * 1000;
    m.adaptiveMs = null; // changement de profil : la nouvelle cadence s'applique immédiatement
    // Hook optionnel : certains collecteurs (vms) gèrent leur cadence
    // adaptative et doivent connaître les intervalles résolus du profil.
    if (typeof m.collector.configure === 'function') {
      m.collector.configure({
        fast: sec.fast * 1000, medium: sec.medium * 1000, slow: sec.slow * 1000,
        wanEnabled: o.wanEnabled // lu uniquement par network — ignoré ailleurs
      });
    }
  }
}

// Stats d'exécution par module (IPC perf:stats, mesure lot C) : cadence de
// base, cadence effective (backoff compris), durées, échecs consécutifs.
function getStats() {
  const out = {};
  for (const [name, m] of Object.entries(MODULES)) {
    out[name] = {
      tier: TIER[name] || null,
      intervalMs: m.interval,
      adaptiveMs: m.adaptiveMs || null,
      effectiveMs: effectiveInterval(m),
      lastMs: m.lastMs,
      avgMs: m.avgMs,
      runs: m.runs || 0,
      failStreak: m.failStreak || 0,
      busy: m.busy,
      seq: m.seq
    };
  }
  return out;
}

module.exports = { start, stop, setEnabled, tick, applyProfile, getStats, MODULES,
  // exports de test (pur) :
  backoffFactor, effectiveInterval, recordRun, FAIL_THRESHOLD, BACKOFF_MAX_MS };
