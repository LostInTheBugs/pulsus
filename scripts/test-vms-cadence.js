'use strict';
// Cadence adaptative vms + tick(force) (audit perf 2026.12, lot D).
// Tests purs : pas d'Electron, pas de collecte réelle (collecteurs stubés).
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require des modules main.
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-vms-cadence-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

const vms = require('../src/main/collectors/vms');
const collectors = require('../src/main/collectors');

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
}

// ── 1. computeNextMs — table « cadence adaptative par technologie » ───────
const TIERS = { fast: 1000, medium: 5000, slow: 30000 };
const idle = { docker: { present: true, running: 0 }, hv: [], vmware: { running: 0 }, vbox: [], qemu: [] };

t('docker présent sans conteneur actif → slow',
  vms.computeNextMs(idle, TIERS) === 30000);
t('docker absent → slow',
  vms.computeNextMs({ docker: { present: false }, hv: [], vmware: { running: 0 }, vbox: [], qemu: [] }, TIERS) === 30000);
t('docker avec conteneurs actifs → medium',
  vms.computeNextMs({ ...idle, docker: { present: true, running: 2 } }, TIERS) === 5000);
t('Hyper-V avec VM active → medium',
  vms.computeNextMs({ ...idle, hv: [{ name: 'vm1', state: 'running' }] }, TIERS) === 5000);
// Revue Fred 2026.12 : Get-VM liste l'inventaire complet, VM arrêtées incluses.
t('Hyper-V VM arrêtée (off) → slow',
  vms.computeNextMs({ ...idle, hv: [{ name: 'vm1', state: 'off' }] }, TIERS) === 30000);
t('Hyper-V VM saved/paused → slow',
  vms.computeNextMs({ ...idle, hv: [{ state: 'saved' }, { state: 'paused' }] }, TIERS) === 30000);
t('Hyper-V VM starting/resuming → medium',
  vms.computeNextMs({ ...idle, hv: [{ state: 'starting' }, { state: 'resuming' }] }, TIERS) === 5000);
t('Hyper-V inventaire mixte (off + running) → medium',
  vms.computeNextMs({ ...idle, hv: [{ state: 'off' }, { state: 'running' }] }, TIERS) === 5000);
t('Hyper-V état en majuscules (Running) → medium',
  vms.computeNextMs({ ...idle, hv: [{ state: 'Running' }] }, TIERS) === 5000);
t('Hyper-V VM sans état → slow (défensif)',
  vms.computeNextMs({ ...idle, hv: [{ name: 'a' }] }, TIERS) === 30000);
t('VMware avec VM active → medium',
  vms.computeNextMs({ ...idle, vmware: { running: 1, memory: 0 } }, TIERS) === 5000);
t('VirtualBox avec VM active → medium',
  vms.computeNextMs({ ...idle, vbox: [{ name: 'v' }] }, TIERS) === 5000);
t('QEMU avec VM active → medium',
  vms.computeNextMs({ ...idle, qemu: [{ name: 'q' }] }, TIERS) === 5000);
t('tout inactif (state vide) → slow',
  vms.computeNextMs({}, TIERS) === 30000);

// ── 2. configure() — réception des intervalles du profil ──────────────────
vms.configure({ fast: 2000, medium: 10000, slow: 60000 }); // profil 'normal'
const tm = vms.getTierMs();
t('configure: intervalles du profil acceptés (2/10/60 s)',
  tm.fast === 2000 && tm.medium === 10000 && tm.slow === 60000);
vms.configure({ medium: 'x', slow: -5, fast: 0 }); // invalides ignorés
const tm2 = vms.getTierMs();
t('configure: valeurs invalides ignorées',
  tm2.medium === 10000 && tm2.slow === 60000 && tm2.fast === 2000);
vms.configure(null); // toléré
t('configure(null) sans plantage', vms.getTierMs().medium === 10000);

// ── 3. effectiveInterval avec cadence adaptative ──────────────────────────
const ei = collectors.effectiveInterval;
t('adaptiveMs prioritaire sur interval (base adaptative)',
  ei({ interval: 60000, adaptiveMs: 5000, failStreak: 0 }) === 5000);
t('backoff s\'applique par-dessus la cadence adaptative',
  ei({ interval: 60000, adaptiveMs: 5000, failStreak: 3 }) === 10000);
t('sans adaptiveMs → cadence du tier',
  ei({ interval: 60000, adaptiveMs: null, failStreak: 0 }) === 60000);
t('plafond BACKOFF_MAX_MS respecté avec adaptatif',
  ei({ interval: 60000, adaptiveMs: 200000, failStreak: 6 }) === collectors.BACKOFF_MAX_MS);

// ── 4. tick(force) + res.nextMs → m.adaptiveMs (intégration, modules stubés) ─
const M = collectors.MODULES;
const saved = { cpu: { ...M.cpu }, enabledBackup: null };
let runs = 0;
M.cpu.collector = { name: 'cpu', collect: async () => { runs++; return { ok: true, nextMs: 4000 }; } };
M.cpu.interval = 10 ** 9; // cadence énorme : sans force, rien ne tourne
M.cpu.last = Date.now();
M.cpu.adaptiveMs = null;
collectors.setEnabled({ cpu: true }); // seuls les modules explicitement activés

(async () => {
  await collectors.tick();          // garde de cadence : skip
  t('tick() sans force : module hors cadence ignoré', runs === 0);
  await collectors.tick(true);      // rafraîchissement manuel : immédiat
  t('tick(true) : cadence ignorée, exécution immédiate', runs === 1);
  t('res.nextMs → m.adaptiveMs (borné)', collectors.getStats().cpu.adaptiveMs === 4000);
  t('cadence effective = adaptative', collectors.getStats().cpu.effectiveMs === 4000);

  // nextMs invalide (< 1 s) → retour à la cadence du tier
  M.cpu.collector = { name: 'cpu', collect: async () => ({ ok: true, nextMs: 10 }) };
  await collectors.tick(true);
  t('nextMs invalide → adaptiveMs null (retour tier)', collectors.getStats().cpu.adaptiveMs === null);

  // Échec → adaptiveMs remise à null (le backoff prend le relais)
  M.cpu.collector = { name: 'cpu', collect: async () => ({ ok: false, error: 'x' }) };
  await collectors.tick(true);
  t('échec collecteur → adaptiveMs null', collectors.getStats().cpu.adaptiveMs === null);

  // Restauration de l'état global du module (autres tests du fichier)
  Object.assign(M.cpu, saved.cpu);
  collectors.setEnabled(Object.fromEntries(Object.keys(M).map(k => [k, true])));

  console.log(`\n${pass} pass, ${fail} fail`);
  fs.rmSync(fakeUserData, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})();