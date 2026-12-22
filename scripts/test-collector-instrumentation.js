'use strict';
// Test de l'instrumentation des collecteurs (audit perf 2026.12, lot B) :
//   1. backoffFactor / effectiveInterval — cadence réduite quand un collecteur
//      échoue en série (×2 dès 3 échecs, ×4 à 6, plafond 5 min, reset au succès) ;
//   2. recordRun — stats d'exécution (lastMs, avgMs EWMA, failStreak, runs) ;
//   3. getStats — forme des stats exposées par module (IPC perf:stats) ;
//   4. history — échantillonnage sur donnée neuve (dataFingerprint + record) :
//      un tick sans collecte nouvelle ne produit pas de point d'historique.
// Modules purs : pas d'Electron ni de collecte réelle (electron mocké pour
// config.js / logger.js uniquement).
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require : collectors → logger → config chargent
// electron au niveau du module (app.getPath pour config.json / logs).
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-instru-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── 1. backoff (pur) ──────────────────────────────────────────────────────
const collectors = require('../src/main/collectors');
const { backoffFactor, effectiveInterval, recordRun, FAIL_THRESHOLD, BACKOFF_MAX_MS } = collectors;
const M = collectors.MODULES;

t('FAIL_THRESHOLD = 3 échecs consécutifs', FAIL_THRESHOLD === 3);
t('backoffFactor: 0/1/2 échecs → ×1',
  backoffFactor(0) === 1 && backoffFactor(1) === 1 && backoffFactor(2) === 1);
t('backoffFactor: 3/4/5 échecs → ×2',
  backoffFactor(3) === 2 && backoffFactor(4) === 2 && backoffFactor(5) === 2);
t('backoffFactor: 6+ échecs → ×4 (plafonné)',
  backoffFactor(6) === 4 && backoffFactor(9) === 4 && backoffFactor(50) === 4);
t('effectiveInterval: sans échec → cadence de base',
  effectiveInterval({ interval: 2000, failStreak: 0 }) === 2000);
t('effectiveInterval: 3 échecs → ×2',
  effectiveInterval({ interval: 2000, failStreak: 3 }) === 4000);
t('effectiveInterval: 6 échecs → ×4',
  effectiveInterval({ interval: 2000, failStreak: 6 }) === 8000);
t('effectiveInterval: plafond 5 min (200 s ×4 → 300 s, pas 800 s)',
  effectiveInterval({ interval: 200000, failStreak: 6 }) === BACKOFF_MAX_MS && BACKOFF_MAX_MS === 300000);
t('effectiveInterval: failStreak undefined → ×1',
  effectiveInterval({ interval: 10000 }) === 10000);

// ── 2. recordRun — stats d'exécution (pur) ────────────────────────────────
const fake = { collector: { name: 'fake' }, interval: 2000, lastMs: null, avgMs: null, failStreak: 0, runs: 0 };
recordRun(fake, 100, true);
t('recordRun: 1er succès → runs=1, lastMs=100, avgMs=100',
  fake.runs === 1 && fake.lastMs === 100 && fake.avgMs === 100 && fake.failStreak === 0);
recordRun(fake, 200, true);
t('recordRun: avgMs = EWMA α=0.3 (0.7×100+0.3×200 = 130)', fake.avgMs === 130);
recordRun(fake, 300, true);
t('recordRun: EWMA suite (0.7×130+0.3×300 = 181)', fake.avgMs === 181);
recordRun(fake, 50, false);
recordRun(fake, 50, false);
t('recordRun: 2 échecs → failStreak=2, runs comptés', fake.failStreak === 2 && fake.runs === 5);
t('recordRun: 2 échecs → pas de backoff (×1)', effectiveInterval(fake) === 2000);
recordRun(fake, 50, false);
t('recordRun: 3e échec → failStreak=3 → cadence ×2 (4 s)',
  fake.failStreak === 3 && effectiveInterval(fake) === 4000);
recordRun(fake, 50, false);
recordRun(fake, 50, false);
t('recordRun: 5 échecs → toujours ×2 (plafond à 6)', effectiveInterval(fake) === 4000);
recordRun(fake, 50, false);
t('recordRun: 6e échec → ×4 (8 s)', effectiveInterval(fake) === 8000);
recordRun(fake, 10, true);
t('recordRun: succès → failStreak reset, cadence de base',
  fake.failStreak === 0 && effectiveInterval(fake) === 2000);
const noCollector = { interval: 1000, lastMs: null, avgMs: null, failStreak: 0, runs: 0 };
let threw = false;
try { recordRun(noCollector, 10, false); } catch { threw = true; }
t('recordRun: module sans .collector ne casse pas (log défensif)', !threw);

// ── 3. getStats — forme exposée (IPC perf:stats) ──────────────────────────
collectors.applyProfile('normal');
const stats = collectors.getStats();
t('getStats: 10 modules', Object.keys(stats).length === 10);
t('getStats: forme par module',
  ['cpu', 'memory', 'gpu'].every(k => {
    const s = stats[k];
    return s && typeof s.intervalMs === 'number' && typeof s.effectiveMs === 'number'
      && 'lastMs' in s && 'avgMs' in s && typeof s.runs === 'number'
      && typeof s.failStreak === 'number' && typeof s.busy === 'boolean';
  }));
t('getStats: tier fast = cpu/memory/network/gpu, slow = connectivity/llm',
  stats.cpu.tier === 'fast' && stats.llm.tier === 'slow' && stats.disks.tier === 'medium');
M.cpu.failStreak = 3;
t('getStats: effectiveMs reflète le backoff (cpu 2 s → 4 s)',
  collectors.getStats().cpu.effectiveMs === 4000);
M.cpu.failStreak = 0;

// ── 4. history — échantillonnage sur donnée neuve ─────────────────────────
const history = require('../src/main/history');
const snap = (at, ts) => ({
  timestamp: ts,
  modules: {
    cpu: { ok: true, at, usage: 42 },
    memory: { ok: true, at, usagePct: 55 },
    network: { ok: true, at, interfaces: [{ rxMBs: 1, txMBs: 0.5 }] },
    gpu: { ok: false, at },
    sensors: { ok: true, at, cpuTemp: 50 },
    battery: { ok: false, at }
  }
});

t('dataFingerprint: mêmes `at` → même empreinte',
  history.dataFingerprint(snap(1000, 5)) === history.dataFingerprint(snap(1000, 6)));
t('dataFingerprint: `at` différent → empreinte différente',
  history.dataFingerprint(snap(1000, 5)) !== history.dataFingerprint(snap(2000, 5)));
t('dataFingerprint: snapshot vide → empreinte stable de zéros',
  history.dataFingerprint({}) === '0|0|0|0|0|0');

history.reset();
const now = Date.now();
history.record('h1', snap(1000, now));
t('record: 1re donnée → 1 échantillon', history.hosts().includes('h1') && history.series('h1', 'cpu', 60).length === 1);
history.record('h1', snap(1000, now + 1)); // tick 1 s sans collecte nouvelle
t('record: tick sans donnée neuve → pas de point (courbes non aplaties)',
  history.series('h1', 'cpu', 60).length === 1);
history.record('h1', snap(2000, now + 2)); // collecte fast (nouveau `at`)
t('record: donnée neuve → 2e échantillon', history.series('h1', 'cpu', 60).length === 2);
history.record('h2', snap(1000, now)); // autre hôte : empreinte indépendante
t('record: hôte indépendant → échantillonné aussi', history.series('h2', 'cpu', 60).length === 1);
history.reset();
history.record('h1', snap(2000, now + 3));
t('reset: empreintes effacées → le même snapshot re-passe',
  history.series('h1', 'cpu', 60).length === 1);

fs.rmSync(fakeUserData, { recursive: true, force: true });

console.log(`\n${pass}/${pass + fail} tests passed`);
process.exit(fail ? 1 : 0);