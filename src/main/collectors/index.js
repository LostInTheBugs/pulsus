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
  disks: 'medium', battery: 'medium', sensors: 'medium', vms: 'medium',
  connectivity: 'slow', llm: 'slow'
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
  vms: { collector: vms, interval: MEDIUM_MS, last: 0, data: null, busy: false, seq: 0 }
};

let osInfo = null;
let timer = null;
let onSnapshot = null;
let enabled = null;

const MODULE_TIMEOUT_MS = 8000;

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

async function tick() {
  const now = Date.now();
  await Promise.allSettled(Object.values(MODULES).map(async m => {
    if (!enabled[m.collector.name]) { m.data = null; return; }
    // Jamais deux exécutions simultanées d'un même collecteur : le tick tourne
    // chaque seconde alors qu'un collecteur peut mettre jusqu'à 8 s — sans cette
    // garde, la réponse lente (ancienne) écrasait la réponse rapide (récente).
    if (m.busy) return;
    if (now - m.last < m.interval) return;
    m.last = now;
    m.busy = true;
    const mySeq = ++m.seq; // seule l'exécution la plus récente peut écrire son résultat
    const startedAt = Date.now(); // horodatage individuel de la mesure
    try {
      const res = await withTimeout(m.collector.collect(), MODULE_TIMEOUT_MS);
      if (mySeq !== m.seq) return; // réponse périmée (une exécution plus récente a démarré) : écartée
      m.data = (res && res.ok) ? { at: startedAt, ...res } : { at: startedAt, ok: false, error: res ? res.error : 'unknown' };
      logger.debug('collectors', 'module', m.collector.name, '→', m.data.ok ? 'OK' : 'ERR ' + m.data.error);
    } catch (e) {
      if (mySeq !== m.seq) return;
      m.data = { at: startedAt, ok: false, error: String(e.message || e) };
      logger.debug('collectors', 'module', m.collector.name, '→ TIMEOUT/ERR', String(e.message || e));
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
function applyProfile(profile, customIntervals) {
  const sec = perfProfiles.resolve(profile, customIntervals);
  for (const [name, m] of Object.entries(MODULES)) {
    const tier = TIER[name];
    if (tier && sec[tier]) m.interval = sec[tier] * 1000;
  }
}

module.exports = { start, stop, setEnabled, tick, applyProfile, MODULES };
