'use strict';
// Régression P1 (audit 2026.12) : la rétention de l'historique était calculée
// depuis pushIntervalMs (2 s par défaut) au lieu du rythme réel de collecte
// (1/s) — à 30 min configurées, seuls 900 points (15 min) étaient conservés ;
// à 2 h, MAX_POINTS=3600 bornait à 1 h effective.
// Verrou : la durée effective de la série doit couvrir la fenêtre configurée,
// et les mesures anciennes doivent être agrégées (buckets de 1 min) au lieu
// d'être silencieusement jetées. Reproduction de Fred : échantillons à 1 Hz,
// forme de snapshot sans module memory (mem/disk doivent rester null, jamais
// inventés à 0 par l'agrégation).
const path = require('path');
const os = require('os');
const fs = require('fs');

const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-test-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron', loaded: true,
  exports: {
    app: { getPath: () => fakeUserData, whenReady: () => Promise.resolve() },
    BrowserWindow: class { constructor() {} loadFile() {} on() {} destroy() {} isDestroyed() { return true; } },
    Tray: class { constructor() {} setToolTip() {} setContextMenu() {} },
    Menu: { buildFromTemplate: () => ({}) },
    ipcMain: { handle: () => {} },
    shell: { openExternal: () => {} },
    nativeImage: { createFromDataURL: () => ({}) }
  }
};

const config = require('../src/main/config');
config.set({ mode: 'standalone', historyEnabled: true, pushIntervalMs: 2000 });
const history = require('../src/main/history');

// `at` par module : parité avec les snapshots réels (chaque collecte horodatée)
const sample = timestamp => ({ timestamp, modules: { cpu: { ok: true, usage: 25, at: timestamp } } });

function fail(msg) { console.error('TEST FAILED — ' + msg); process.exit(1); }
const ok = [];

// ---- Ph1 : durée effective = fenêtre configurée (repro Fred, 30 et 120 min)
for (const minutes of [30, 120]) {
  config.set({ historyMinutes: minutes });
  history.reset();
  const end = Date.now();
  for (let i = minutes * 60 - 1; i >= 0; i--) history.record('local', sample(end - i * 1000));
  const s = history.series('local', 'cpu', minutes);
  if (!s.length) fail(`série vide pour ${minutes} min`);
  const duration = (s[s.length - 1].ts - s[0].ts) / 1000;
  // Ancien code : 900 pts / ~15 min pour 30 min ; 3600 pts / ~60 min pour 120 min
  if (duration < (minutes - 2) * 60) fail(`${minutes} min : durée effective ${Math.round(duration / 60)} min < ${minutes - 2} min`);
  if (s.length < 1700) fail(`${minutes} min : ${s.length} points (< 1700 attendus)`);
  ok.push(`${minutes} min → ${s.length} pts, durée ${Math.round(duration / 60)} min`);
}

// ---- Ph2 : agrégation progressive (fin de la Ph1 : rétention 120 min en mémoire)
history.flush();
let data;
try { data = JSON.parse(fs.readFileSync(history.historyPath(), 'utf8')); }
catch (e) { fail('history.json illisible : ' + e.message); }
const buf = data.local;
if (!Array.isArray(buf)) fail('buffer local absent du fichier');
const raw = buf.filter(p => !p.agg);
const agg = buf.filter(p => p.agg);
// 30 min de brut (~1800 pts) + ~90 min agrégées en buckets de 1 min (~90 pts)
if (raw.length < 1700 || raw.length > 1950) fail(`zone brute inattendue : ${raw.length} points`);
if (agg.length < 80 || agg.length > 100) fail(`buckets agrégés inattendus : ${agg.length}`);
for (let i = 1; i < agg.length; i++) {
  if (agg[i].ts - agg[i - 1].ts !== 60000) fail(`buckets non contigus : écart ${agg[i].ts - agg[i - 1].ts} ms`);
}
// La zone brute couvre bien la fenêtre récente (~30 min)
const rawSpan = (Math.max(...raw.map(p => p.ts)) - Math.min(...raw.map(p => p.ts))) / 60000;
if (rawSpan < 29 || rawSpan > 31) fail(`zone brute : span ${rawSpan.toFixed(1)} min (attendu ~30)`);
// Métriques absentes du snapshot : null partout, jamais 0 inventé par l'agrégation
// (le sample compact a mem/gpu/netRx/netTx/temp/batt — tous absents du repro)
const invented = buf.some(p => ['mem', 'gpu', 'netRx', 'netTx', 'temp', 'batt', 'cpuSpeed'].some(k => p[k] != null));
if (invented) fail('valeur non-null inventée par l\'agrégation sur une métrique absente');
if (buf.some(p => p.cpu !== 25)) fail('cpu inattendu après agrégation (attendu 25 partout)');
// Les buckets agrégés portent la moyenne des samples de leur minute
const firstAgg = agg[0];
if (typeof firstAgg.cpu !== 'number') fail('bucket agrégé sans cpu');

console.log('RETENTION:', ok.join(' | '));
console.log(`AGGREGATION: ${raw.length} pts bruts (~30 min) + ${agg.length} buckets 1 min, mem/disk null respectés`);
console.log('TEST PASSED (retention by timestamps + progressive aggregation)');