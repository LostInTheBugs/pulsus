'use strict';
// Lot C — mesure avant/après (audit perf 2026.12).
// Boucle de collecte RÉELLE hors Electron (electron mocké, userData temporaire) :
//   phase 1 : coût d'exécution de chaque collecteur (3 passes) ;
//   phase 2 : surcoût de la boucle par profil — realtime (cadence d'origine,
//             « avant »), normal, economy (« après ») : CPU process, RSS,
//             exécutions par module, échantillons d'historique vs ticks ;
//   phase 3 : backoff en action (collecteur en échec → cadence ×2 puis ×4) ;
//   phase 4 : preuve d'échantillonnage — points d'historique ≠ ticks.
// Note : le CPU des child-process systeminformation (lsblk, docker…) n'est pas
// compté — seule l'empreinte du process principal est mesurée, comme l'app.
// Usage : node scripts/perf-baseline.js [secondesParProfil=60]
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require des modules main (config/logger/collectors).
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-baseline-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

const collectors = require('../src/main/collectors');
const network = require('../src/main/collectors/network');
const history = require('../src/main/history');

const DURATION_S = Math.max(10, Number(process.argv[2]) || 60);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(d));

function allEnabled() {
  return Object.fromEntries(Object.keys(collectors.MODULES).map(k => [k, true]));
}

// Remet les compteurs/stats d'exécution à zéro (outil de mesure : on veut
// des stats attribuables au seul profil courant).
function resetStats() {
  for (const m of Object.values(collectors.MODULES)) {
    m.runs = 0; m.lastMs = null; m.avgMs = null; m.failStreak = 0; m.last = 0;
  }
}

async function phase1() {
  console.log(`\n== Phase 1 — coût d'exécution par collecteur (3 passes) ==`);
  console.log('module        min      avg      max   (ms)');
  const rows = [];
  for (const [name, m] of Object.entries(collectors.MODULES)) {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const t0 = process.hrtime.bigint();
      try { await m.collector.collect(); } catch { /* best-effort */ }
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    const min = Math.min(...times), max = Math.max(...times);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    rows.push({ name, min, avg, max });
    console.log(`${name.padEnd(13)} ${fmt(min).padStart(7)} ${fmt(avg).padStart(8)} ${fmt(max).padStart(8)}`);
  }
  return rows;
}

async function phase2(profile) {
  collectors.applyProfile(profile);
  resetStats();
  history.reset();
  const before = collectors.getStats();
  let snapshots = 0;
  let hostname = null;
  collectors.start(snap => {
    snapshots++;
    hostname = (snap.host && snap.host.hostname) || 'local';
    history.record(hostname, snap);
  }, allEnabled());
  const nc0 = network.getCallCount();
  const cpu0 = process.cpuUsage();
  const rss0 = process.memoryUsage().rss;
  const t0 = Date.now();
  await sleep(DURATION_S * 1000);
  const wall = Date.now() - t0;
  const cpu1 = process.cpuUsage(cpu0);
  const rss1 = process.memoryUsage().rss;
  collectors.stop();
  const after = collectors.getStats();
  const cpuMs = (cpu1.user + cpu1.system) / 1000;
  const cpuPct = (cpuMs / wall) * 100;
  const winSec = Math.ceil(wall / 1000) + 2;
  const samples = history.series(hostname, 'cpu', winSec).length;
  const runs = {};
  for (const k of Object.keys(collectors.MODULES)) {
    runs[k] = after[k].runs - (before[k] ? before[k].runs : 0);
  }
  console.log(`\n-- profil ${profile} — ${Math.round(wall / 1000)} s de collecte --`);
  console.log(`CPU process : ${fmt(cpuMs, 0)} ms sur ${Math.round(wall / 1000)} s  =  ${fmt(cpuPct, 2)} % d'un cœur`);
  console.log(`RSS         : ${fmt(rss0 / 1048576)} → ${fmt(rss1 / 1048576)} Mo  (Δ ${fmt((rss1 - rss0) / 1048576)} Mo)`);
  console.log(`ticks/snapshots : ${snapshots}   échantillons historique (cpu) : ${samples}   (ancien code : ${snapshots})`);
  console.log('exécutions par module : ' + Object.entries(runs).map(([k, v]) => `${k}=${v}`).join(' '));
  const slow = Object.entries(after).filter(([, s]) => s.avgMs != null && s.avgMs >= 100)
    .map(([k, s]) => `${k} avg=${fmt(s.avgMs, 0)}ms`);
  if (slow.length) console.log('collecteurs lents (avg ≥ 100 ms) : ' + slow.join(', '));
  // Appels internes network (lot E) : preuve chiffrée de la réduction.
  // « ancien code » = une lecture par exécution network (routes/passerelle/
  // interfaces relues à chaque tick — comportement d'avant lot E).
  const nc1 = network.getCallCount();
  const dc = {};
  for (const k of Object.keys(nc1)) dc[k] = nc1[k] - (nc0[k] || 0);
  const perH = v => Math.round(v * 3600000 / wall);
  const red = runs.network > 0 ? Math.round((1 - dc.routes / runs.network) * 1000) / 10 : 0;
  console.log(`appels internes network : stats=${dc.stats} ifaces=${dc.ifaces} gateway=${dc.gateway} routes=${dc.routes} wan=${dc.wan} netstat=${dc.netstat}`);
  console.log(`   routes : ${dc.routes} lecture(s)/${Math.round(wall / 1000)} s = ${perH(dc.routes)}/h — ancien code : ${runs.network}/${Math.round(wall / 1000)} s = ${perH(runs.network)}/h (−${red} %)`);
  console.log(`   passerelle : ${dc.gateway}/${Math.round(wall / 1000)} s = ${perH(dc.gateway)}/h — ancien code : ${perH(runs.network)}/h ; interfaces : ${dc.ifaces} (ancien code : cache permanent, IP jamais re-lues)`);
  return { profile, wall, cpuMs, cpuPct, rss1, snapshots, samples, runs, netCalls: dc };
}

async function phase3() {
  console.log('\n== Phase 3 — backoff : collecteur en échec consécutif ==');
  collectors.applyProfile('normal'); // cpu = 2 s (tier fast)
  const cpu = collectors.MODULES.cpu;
  const original = cpu.collector;
  // Seuls cpu tourne : les autres modules ont « tourné » à l'instant.
  for (const [name, m] of Object.entries(collectors.MODULES)) {
    if (name !== 'cpu') m.last = Date.now();
  }
  // Même nom que le vrai module : la garde `enabled[name]` du tick doit passer.
  cpu.collector = { name: 'cpu', collect: async () => ({ ok: false, error: 'demo échec' }) };
  cpu.failStreak = 0; cpu.runs = 0; cpu.last = 0;
  console.log('échec  failStreak  cadence effective (base 2000 ms)');
  for (let i = 1; i <= 7; i++) {
    cpu.last = 0; // force l'exécution au prochain tick
    await collectors.tick();
    const s = collectors.getStats().cpu;
    console.log(`  ${i}    ${String(s.failStreak).padStart(9)}    ${String(s.effectiveMs).padStart(6)} ms`);
  }
  // Restauration : le premier succès remet la cadence de base.
  cpu.collector = original;
  cpu.last = 0;
  await collectors.tick();
  const s = collectors.getStats().cpu;
  console.log(`succès → failStreak=${s.failStreak}, cadence effective=${s.effectiveMs} ms (retour base)`);
  cpu.failStreak = 0;
}

async function main() {
  console.log(`pulsus perf-baseline — ${os.hostname()} (${os.platform()} ${os.arch()}, node ${process.version})`);
  console.log(`durée par profil : ${DURATION_S} s`);
  await phase1();
  const results = [];
  // realtime = cadence d'origine (avant les profils) ; economy = cadence minimale.
  for (const profile of ['realtime', 'normal', 'economy']) {
    results.push(await phase2(profile));
  }
  await phase3();
  console.log('\n== Synthèse ==');
  console.log('profil     CPU% cœur   CPU ms    snapshots  échantillons  ratio éch./snap');
  for (const r of results) {
    console.log(`${r.profile.padEnd(9)} ${fmt(r.cpuPct, 2).padStart(8)} ${fmt(r.cpuMs, 0).padStart(9)} ${String(r.snapshots).padStart(10)} ${String(r.samples).padStart(12)}   ${fmt(r.samples / Math.max(1, r.snapshots), 2)}`);
  }
  fs.rmSync(fakeUserData, { recursive: true, force: true });
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });