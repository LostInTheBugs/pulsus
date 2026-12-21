'use strict';
// Agrégateur de collecteurs — chaque module a sa propre cadence de
// rafraîchissement, le snapshot fusionné est émis via un callback.

const fs = require('fs');
const path = require('path');
const os = require('os');
const si = require('systeminformation');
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

const DEBUG_LOG = path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'pulsus', 'pulsus-debug.log');
function dlog(...args) {
  try {
    fs.mkdirSync(path.dirname(DEBUG_LOG), { recursive: true });
    fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${args.join(' ')}\n`);
  } catch { /* ignore */ }
}

const FAST_MS = 2000;   // cpu, memory, network, gpu
const MEDIUM_MS = 10000; // disks, battery, sensors
const SLOW_MS = 60000;  // connectivity, llm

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
      dlog('module', m.collector.name, '→', m.data.ok ? 'OK' : 'ERR ' + m.data.error);
    } catch (e) {
      if (mySeq !== m.seq) return;
      m.data = { at: startedAt, ok: false, error: String(e.message || e) };
      dlog('module', m.collector.name, '→ TIMEOUT/ERR', String(e.message || e));
    } finally {
      m.busy = false;
    }
  }));
  dlog('tick: all modules settled');
  const os = await withTimeout(staticInfo(), 5000).catch(() => ({}));
  const snapshot = {
    timestamp: Date.now(),
    host: {
      hostname: os.hostname || require('os').hostname(),
      platform: os.platform || process.platform,
      distro: os.distro || null,
      release: os.release || null,
      arch: os.arch || process.arch,
      kernel: os.kernel || null,
      uptime: Math.floor(process.uptime())
    },
    modules: {}
  };
  for (const [name, m] of Object.entries(MODULES)) snapshot.modules[name] = m.data;
  dlog('tick: snapshot built, onSnapshot set =', !!onSnapshot);
  if (onSnapshot) onSnapshot(snapshot);
  return snapshot;
}

function start(cb, enabledModules) {
  dlog('collectors.start called');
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

module.exports = { start, stop, setEnabled, tick, MODULES };
