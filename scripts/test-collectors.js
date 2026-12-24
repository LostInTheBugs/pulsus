'use strict';
// Test du contrat des collecteurs (audit 2026.12 P2-5) : on vérifie les
// VALEURS et ERREURS retournées, pas seulement "ok !== undefined".
// Chaque collecteur a un payload documenté ; on contrôle types, bornes et
// cohérence (dont uptime = durée de la MACHINE, pas du process — audit P2-1).
// Run: node scripts/test-collectors.js

const os = require('os');
const c = require('../src/main/collectors');

const mods = { cpu: true, memory: true, disks: true, battery: true, network: true, connectivity: true, sensors: true, gpu: true, llm: true, vms: true };
const EXPECT_ALL = ['cpu', 'memory', 'network', 'battery', 'sensors', 'gpu', 'disks', 'connectivity', 'llm', 'vms'];

const ok = [];
const bad = [];
const check = (cond, msg) => (cond ? ok.push(msg) : bad.push(msg));
const num = v => typeof v === 'number' && Number.isFinite(v);
const inR = (v, lo, hi) => num(v) && v >= lo && v <= hi;
const arr = v => Array.isArray(v);

const t0 = Date.now();
c.start(s => {
  // Les modules lents (vms MEDIUM 10 s, llm/connectivity SLOW 60 s) tournent
  // en arrière-plan : on attend que TOUS les modules activés aient une donnée
  // (max 20 s), sinon les assertions porteraient sur des données null.
  const missing = EXPECT_ALL.filter(name => s.modules[name] == null);
  if (missing.length && Date.now() - t0 < 20000) return;
  finish(s, missing);
}, mods);

function finish(s, missing) {
  // --- host ---
  check(typeof s.host.hostname === 'string' && s.host.hostname.length > 0, 'host.hostname non vide');
  check(inR(s.host.uptime, 0, 10 * 365 * 24 * 3600), `host.uptime plausible (${s.host.uptime})`);
  // uptime = durée de la MACHINE (os.uptime), pas du process Electron (audit P2-1).
  // Tolérance ±5 s : l'échantillon est pris quelques instants avant/après la mesure.
  const osUp = Math.floor(os.uptime());
  check(Math.abs(s.host.uptime - osUp) <= 5,
    `host.uptime ≈ os.uptime() ±5 s (reçu ${s.host.uptime}, machine ${osUp}, process ${Math.floor(process.uptime())})`);
  check(num(s.timestamp) && Math.abs(s.timestamp - Date.now()) < 10000, 'timestamp récent');

  // --- présence des 10 modules (donnée non null = collecteur exécuté) ---
  for (const name of EXPECT_ALL) {
    check(s.modules[name] != null, `modules.${name} présent (collecté)${missing.includes(name) ? ' — MANQUANT après 20 s' : ''}`);
  }

  // --- contrat ok/error de chaque collecteur ---
  const m = s.modules;
  for (const name of EXPECT_ALL) {
    const v = m[name];
    if (!v || typeof v !== 'object') continue;
    check(typeof v.ok === 'boolean', `${name}.ok booléen`);
    if (v.ok === false) check(typeof v.error === 'string' && v.error.length > 0, `${name}.error non vide si ok:false (${JSON.stringify(v.error)})`);
  }

  // --- valeurs si ok:true ---
  if (m.cpu && m.cpu.ok) {
    check(inR(m.cpu.usage, 0, 100), `cpu.usage ∈ [0,100] (${m.cpu.usage})`);
    check(arr(m.cpu.perCore) && m.cpu.perCore.every(num), 'cpu.perCore tableau de nombres finis');
    check(num(m.cpu.cores) && m.cpu.cores > 0, `cpu.cores > 0 (${m.cpu.cores})`);
    check(num(m.cpu.loadAvg) && m.cpu.loadAvg >= 0, `cpu.loadAvg ≥ 0 (${m.cpu.loadAvg})`);
    check(typeof m.cpu.brand === 'string', 'cpu.brand chaîne');
  }
  if (m.memory && m.memory.ok) {
    check(num(m.memory.totalGB) && m.memory.totalGB > 0, `memory.totalGB > 0 (${m.memory.totalGB})`);
    check(m.memory.usagePct === null || inR(m.memory.usagePct, 0, 100), `memory.usagePct null ou [0,100] (${m.memory.usagePct})`);
    check(num(m.memory.usedGB) && num(m.memory.totalGB) && m.memory.usedGB <= m.memory.totalGB + 0.1, 'memory.usedGB ≤ totalGB');
    // top : rafraîchi toutes les 30 s seulement — null légitime si processes()
    // n'a pas abouti (coûteux) au moment du tick.
    check(m.memory.top === null || arr(m.memory.top), `memory.top null ou tableau (${m.memory.top === null ? 'null' : typeof m.memory.top})`);
  }
  if (m.network && m.network.ok) {
    check(arr(m.network.interfaces), 'network.interfaces tableau');
    for (const i of m.network.interfaces) {
      check(typeof i.iface === 'string' && i.iface.length > 0, `network.iface (${i.iface})`);
      check(i.rxMBs === null || (num(i.rxMBs) && i.rxMBs >= 0), `network.rxMBs ≥ 0 (${i.rxMBs})`);
      check(i.txMBs === null || (num(i.txMBs) && i.txMBs >= 0), `network.txMBs ≥ 0 (${i.txMBs})`);
    }
    check(arr(m.network.routes), 'network.routes tableau');
  }
  if (m.battery && m.battery.ok) {
    check(typeof m.battery.present === 'boolean', 'battery.present booléen');
    if (m.battery.present) {
      check(m.battery.percent === null || inR(m.battery.percent, 0, 100), `battery.percent ∈ [0,100] (${m.battery.percent})`);
      check(typeof m.battery.isCharging === 'boolean', 'battery.isCharging booléen');
    }
  }
  if (m.sensors && m.sensors.ok) {
    check(m.sensors.cpuTemp === null || inR(m.sensors.cpuTemp, -50, 150), `sensors.cpuTemp null ou [-50,150] (${m.sensors.cpuTemp})`);
    check(arr(m.sensors.coresTemp) && m.sensors.coresTemp.every(v => inR(v, -50, 200)), 'sensors.coresTemp bornées');
    check(arr(m.sensors.fans), 'sensors.fans tableau');
    check(arr(m.sensors.smart), 'sensors.smart tableau');
  }
  if (m.gpu && m.gpu.ok) {
    check(arr(m.gpu.controllers), 'gpu.controllers tableau');
    for (const g of m.gpu.controllers) {
      check(g.utilizationPct === null || inR(g.utilizationPct, 0, 100), `gpu.utilizationPct ∈ [0,100] (${g.utilizationPct})`);
      check(g.temperature === null || inR(g.temperature, -50, 150), `gpu.temperature ∈ [-50,150] (${g.temperature})`);
      // vramGB = 0 légitime (GPU virtuel/intégré sans VRAM dédiée)
      check(g.vramGB === null || (num(g.vramGB) && g.vramGB >= 0), `gpu.vramGB ≥ 0 (${g.vramGB})`);
    }
    check(arr(m.gpu.displays), 'gpu.displays tableau');
  }
  if (m.disks && m.disks.ok) {
    check(arr(m.disks.filesystems), 'disks.filesystems tableau');
    for (const f of m.disks.filesystems) {
      check(inR(f.usePct, 0, 100), `disks.usePct ∈ [0,100] (${f.usePct})`);
      check(num(f.totalGB) && f.totalGB > 0, `disks.totalGB > 0 (${f.totalGB})`);
    }
    check(arr(m.disks.physical), 'disks.physical tableau');
  }
  if (m.connectivity && m.connectivity.ok) {
    check(arr(m.connectivity.usb), 'connectivity.usb tableau');
    check(arr(m.connectivity.bluetooth), 'connectivity.bluetooth tableau');
  }
  if (m.llm && m.llm.ok) {
    check(typeof m.llm.detected === 'boolean', 'llm.detected booléen');
    check(arr(m.llm.servers), 'llm.servers tableau');
  }
  if (m.vms && m.vms.ok) {
    check(m.vms.hypervisor === null || typeof m.vms.hypervisor === 'string', `vms.hypervisor (${m.vms.hypervisor})`);
    check(arr(m.vms.vms), 'vms.vms tableau');
    check(m.vms.docker && typeof m.vms.docker === 'object', 'vms.docker objet');
  }

  // --- verdict ---
  console.log('HOST:', JSON.stringify(s.host));
  console.log('CHECKS:', ok.length, 'réussis,', bad.length, 'échoués');
  for (const b of bad) console.error('ECHEC:', b);
  if (bad.length) { process.exit(1); }
  console.log('TEST PASSED (' + ok.length + ' assertions)');
  process.exit(0);
}

setTimeout(() => { console.error('TIMEOUT'); process.exit(1); }, 60000);