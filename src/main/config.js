'use strict';
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const perfProfiles = require('./perf-profiles');

const DEFAULTS = {
  mode: 'standalone', // 'standalone' | 'master' | 'slave'
  port: Number(process.env.PORT) || 8597,
  discoveryPort: Number(process.env.DISCOVERY_PORT) || 8598,
  masterIp: '',
  masterToken: '',        // jeton d'accès au master (mode esclave — T2)
  authToken: '',          // généré au premier démarrage du master
  bindAddress: '127.0.0.1', // '127.0.0.1' | '0.0.0.0' — exposition LAN explicite
  autoApproveSlaves: false,
  webAccess: true,
  pushIntervalMs: 2000,
  theme: 'dark',        // 'dark' | 'light' | 'amoled' | 'compact'
  accent: '#4fc3f7',    // couleur d'accent (widget, paramètres, dashboard)
  logLevel: 'info',     // 'debug' | 'info' | 'warn' | 'error'
  chartMode: 'instant', // 'instant' | 'history' (courbes)
  historyEnabled: true,
  historyMinutes: 30,   // fenêtre de l'historique en mémoire
  perfProfile: 'normal', // 'economy' | 'normal' | 'realtime' | 'battery' | 'custom'
  customIntervals: { fast: 2, medium: 10, slow: 60 }, // secondes — profil 'custom' uniquement
  wanEnabled: true, // détection WAN (IP publique) — désactivable dans les paramètres (revue 2026.12)
  autoStart: false,     // démarrage au login (Windows/macOS/Linux)
  syncMode: 'push',     // maître ↔ esclave : 'push' | 'pull' | 'both'
  language: 'auto',     // 'auto' | 'fr' | 'en'
  widget: {
    alwaysOnTop: true,
    opacity: 0.95,
    width: 360,
    height: 620
  },
  modules: {
    cpu: true, memory: true, disks: true, battery: true, network: true,
    connectivity: true, sensors: true, gpu: true, llm: true, vms: true
  },
  // Mode "dans la barre" : tray texte Windows / menu bar macOS
  barMode: { enabled: false, metrics: ['cpu'], style: 'num' },
  checkUpdates: true,
  updateIntervalSec: 3600,  // cadence de vérification des mises à jour (min 900)
  autoUpdate: false,        // téléchargement automatique d'une nouvelle version
  lastAutoUpdate: ''        // interne : dernière version téléchargée automatiquement
};

let cache = null;

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

// Normalise les valeurs énumérées (répare une config corrompue — ex. le bug
// 015 où le badge traduit était réécrit dans mode, donnant
// "mode.mode.mode.mode.maitre").
function normalize(v, allowed, def) {
  if (v == null) return def;
  const s = String(v).toLowerCase();
  if (allowed.includes(s)) return s;
  if (s.includes('maitre') || s.includes('master')) return 'master';
  if (s.includes('esclave') || s.includes('slave')) return 'slave';
  if (s.includes('autonome') || s.includes('standalone')) return 'standalone';
  return def;
}

// Entier borné ; valeur absente ou illisible → défaut
function int(v, min, max, def) {
  if (v === null || v === '' || typeof v === 'boolean') return def;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

const PUSH_MIN_MS = 250;
const PUSH_MAX_MS = 60000;
const SYNC_MODES = ['push', 'pull', 'both'];
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

// Config échangée entre maître et slave : ne garde que des valeurs VALIDES,
// null compris dans les rejets (un ancien maître en envoie encore).
function sanitizeRemote(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.modules && typeof patch.modules === 'object') {
    const mods = {};
    for (const k of Object.keys(DEFAULTS.modules)) if (typeof patch.modules[k] === 'boolean') mods[k] = patch.modules[k];
    if (Object.keys(mods).length) out.modules = mods;
  }
  const push = int(patch.pushIntervalMs, PUSH_MIN_MS, PUSH_MAX_MS, null);
  if (push !== null) out.pushIntervalMs = push;
  if (LOG_LEVELS.includes(patch.logLevel)) out.logLevel = patch.logLevel;
  if (SYNC_MODES.includes(patch.syncMode)) out.syncMode = patch.syncMode;
  return out;
}

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    cache = { ...DEFAULTS, ...parsed, widget: { ...DEFAULTS.widget, ...(parsed.widget || {}) }, modules: { ...DEFAULTS.modules, ...(parsed.modules || {}) }, customIntervals: { ...DEFAULTS.customIntervals, ...(parsed.customIntervals || {}) } };
  } catch {
    cache = { ...DEFAULTS, widget: { ...DEFAULTS.widget }, modules: { ...DEFAULTS.modules }, customIntervals: { ...DEFAULTS.customIntervals } };
  }
  return repair(cache);
}

// Réparation des valeurs corrompues — à la lecture ET à l'écriture
function repair(cache) {
  cache.port = int(cache.port, 1, 65535, DEFAULTS.port);
  cache.discoveryPort = int(cache.discoveryPort, 1, 65535, DEFAULTS.discoveryPort);
  cache.pushIntervalMs = int(cache.pushIntervalMs, PUSH_MIN_MS, PUSH_MAX_MS, DEFAULTS.pushIntervalMs);
  cache.mode = normalize(cache.mode, ['standalone', 'master', 'slave'], 'standalone');
  cache.syncMode = SYNC_MODES.includes(cache.syncMode) ? cache.syncMode : 'push';
  cache.chartMode = ['instant', 'history'].includes(cache.chartMode) ? cache.chartMode : 'instant';
  cache.language = ['auto', 'fr', 'en'].includes(cache.language) ? cache.language : 'auto';
  cache.logLevel = LOG_LEVELS.includes(cache.logLevel) ? cache.logLevel : 'info';
  cache.theme = ['dark', 'light', 'amoled', 'compact'].includes(cache.theme) ? cache.theme : 'dark';
  cache.perfProfile = perfProfiles.isValid(cache.perfProfile) ? cache.perfProfile : perfProfiles.DEFAULT_PROFILE;
  // customIntervals : bornés comme au moment de l'usage (resolve), pour que
  // la valeur stockée reste égale à la valeur effective
  cache.customIntervals = perfProfiles.resolve(perfProfiles.CUSTOM, cache.customIntervals);
  // barMode : migration depuis l'ancien format {metric:'cpu'} → {metrics:[...]}
  const bar = { ...(cache.barMode || {}) };
  if (typeof bar.metric === 'string' && !Array.isArray(bar.metrics)) bar.metrics = [bar.metric];
  bar.metrics = (Array.isArray(bar.metrics) ? bar.metrics : ['cpu']).filter(m => ['cpu', 'mem', 'gpu', 'net', 'temp'].includes(m));
  if (!bar.metrics.length) bar.metrics = ['cpu'];
  bar.style = ['num', 'graph', 'both'].includes(bar.style) ? bar.style : 'num';
  cache.barMode = { enabled: !!bar.enabled, metrics: bar.metrics, style: bar.style };
  return cache;
}

function save(cfg) {
  cache = cfg;
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
}

function set(patch) {
  const cfg = load();
  const next = { ...cfg, ...patch, widget: { ...cfg.widget, ...(patch.widget || {}) }, modules: { ...cfg.modules, ...(patch.modules || {}) }, customIntervals: { ...cfg.customIntervals, ...(patch.customIntervals || {}) } };
  save(repair(next));
  return next;
}

module.exports = { DEFAULTS, load, save, set, configPath, sanitizeRemote };
