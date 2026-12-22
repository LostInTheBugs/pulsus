'use strict';
// Test des profils de cadence de collecte (audit perf 2026.12, « Pulsus doit
// rester discret ») :
//   1. perf-profiles.resolve — triplet par profil, bornes du profil custom ;
//   2. collectors.applyProfile — intervalles effectifs des 10 modules ;
//   3. config — normalisation perfProfile + fusion customIntervals.
// Module pur : pas d'Electron ni de collecte réelle (electron mocké pour
// config.js uniquement).
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require : collectors → logger → config chargent
// electron au niveau du module (app.getPath pour le chemin config.json).
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-perf-'));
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

// ── 1. perf-profiles (pur) ────────────────────────────────────────────────
const pp = require('../src/main/perf-profiles');

t('economy = 5/30/120 s', eq(pp.resolve('economy'), { fast: 5, medium: 30, slow: 120 }));
t('normal = 2/10/60 s', eq(pp.resolve('normal'), { fast: 2, medium: 10, slow: 60 }));
t('realtime = 1/5/30 s', eq(pp.resolve('realtime'), { fast: 1, medium: 5, slow: 30 }));
t('battery = 10/60/180 s', eq(pp.resolve('battery'), { fast: 10, medium: 60, slow: 180 }));
t('profil inconnu → normal', eq(pp.resolve('banana'), pp.resolve('normal')));
t('profil null → normal', eq(pp.resolve(null), pp.resolve('normal')));
t('custom complet 7/8/9', eq(pp.resolve('custom', { fast: 7, medium: 8, slow: 9 }), { fast: 7, medium: 8, slow: 9 }));
t('custom absent → normal', eq(pp.resolve('custom'), pp.resolve('normal')));
const clamped = pp.resolve('custom', { fast: 0.4, medium: 5000, slow: 'x' });
t('custom borné (0.4→1, 5000→3600, invalide→60)', clamped.fast === 1 && clamped.medium === 3600 && clamped.slow === 60);
t('isValid: economy/normal/realtime/battery/custom', ['economy', 'normal', 'realtime', 'battery', 'custom'].every(p => pp.isValid(p)));
t('isValid refuse banana/null/undefined', !pp.isValid('banana') && !pp.isValid(null) && !pp.isValid(undefined));

// ── 2. collectors.applyProfile ────────────────────────────────────────────
const collectors = require('../src/main/collectors');
const M = collectors.MODULES;

collectors.applyProfile('economy');
t('economy: fast (cpu/mem/network/gpu) = 5 s',
  M.cpu.interval === 5000 && M.memory.interval === 5000 && M.network.interval === 5000 && M.gpu.interval === 5000);
t('economy: medium (disks/battery/sensors) = 30 s',
  M.disks.interval === 30000 && M.battery.interval === 30000 && M.sensors.interval === 30000);
t('economy: slow (connectivity/llm/vms) = 120 s',
  M.connectivity.interval === 120000 && M.llm.interval === 120000 && M.vms.interval === 120000);

collectors.applyProfile('realtime');
t('realtime: tous les modules ∈ {1,5,30} s (aucun tier oublié)',
  Object.values(M).every(m => [1000, 5000, 30000].includes(m.interval)));

collectors.applyProfile('custom', { fast: 3, medium: 4, slow: 5 });
t('custom: 3/4/5 s appliqués',
  M.cpu.interval === 3000 && M.disks.interval === 4000 && M.connectivity.interval === 5000);

collectors.applyProfile('normal');
t('retour normal: 2/10/60 s',
  M.cpu.interval === 2000 && M.sensors.interval === 10000 && M.llm.interval === 60000);
t('10 modules couverts par applyProfile', Object.keys(M).length === 10);

// ── 3. config (electron mocké en tête de fichier) ─────────────────────────
// config.json corrompu : profil inconnu + intervalles invalides
fs.writeFileSync(path.join(fakeUserData, 'config.json'),
  JSON.stringify({ perfProfile: 'banana', customIntervals: { fast: 'x', medium: -5, slow: 99999 } }));
const config = require('../src/main/config');
const c = config.load();
t('config: perfProfile corrompu → normal', c.perfProfile === 'normal');
t('config: customIntervals corrompus → bornés (x→2, -5→1, 99999→3600)',
  eq(c.customIntervals, { fast: 2, medium: 1, slow: 3600 }));

config.set({ perfProfile: 'economy', customIntervals: { fast: 9 } });
const c2 = config.load();
t('config: perfProfile persisté', c2.perfProfile === 'economy');
t('config: customIntervals fusionné (fast=9, reste borné)', eq(c2.customIntervals, { fast: 9, medium: 1, slow: 3600 }));

fs.rmSync(fakeUserData, { recursive: true, force: true });

console.log(`\n${pass}/${pass + fail} tests passed`);
process.exit(fail ? 1 : 0);