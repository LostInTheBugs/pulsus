'use strict';
// Lot C — mesure avant/après (audit perfs 2026.12).
//
// Mesure la boucle de collecte réelle hors Electron (electron mocké, userData
// temporaire) :
//   phase 1 : coût d'exécution par collecteur (3 passes) ;
//   phase 2 : surcoût de boucle par profil — realtime (cadence d'origine,
//             « avant »), normal, economy (« après ») ;
//   phase 3 : backoff en action (collecteur en échec → cadence ×2 puis ×4).
//
// CPU réel — la CPU du process node ne suffit pas : les collecteurs lancent
// beaucoup de processus enfants (powershell, route, netstat, tasklist, wmic,
// VBoxManage, pgrep…). Deux mesures complémentaires :
//   - enfants : les 6 entrées de child_process (exec/execFile/spawn + Sync)
//     sont comptées (par commande : nb, temps total/max, timeouts, erreurs).
//     L'instrumentation est posée AVANT le chargement de systeminformation
//     (ses libs destructurent exec au chargement) ;
//   - arbre de processus : un sampler compagnon (perf-baseline-sampler.js)
//     lit la CPU/RSS cumulées de l'arbre (racine = ce process) pendant la
//     phase 2. Intervalle selon plateforme : linux 100 ms, macOS 500 ms,
//     Windows 2 s. Biais par construction : les enfants plus courts que
//     l'intervalle peuvent être manqués (macOS/Windows) — sous-comptage,
//     jamais sur-comptage. Le sampler est exclu de la comptabilité.
//
// Métriques par profil (phase 2) : durée avg/P95/max + timeouts par
// collecteur, nombre d'enfants, requêtes WAN, taux de hits des caches
// (réseau et vms), activations de fallback (source réseau), RSS du process
// et de l'arbre.
//
// Scénarios (protocole Fred, 10 min chacun) : --scenario no-virtualization |
// docker-active | vms-active | no-internet. Le snapshot d'environnement
// (online, docker, VM) auto-décrit l'état réel de la machine. Les résultats
// sont écrits dans results/*.json et comparés avec --compare f1 f2…
//
// Usage : node scripts/perf-baseline.js [--duration S] [--profile a,b,c]
//           [--phases 1,2,3] [--scenario nom] [--label texte]
//           [--results-dir dir] [--compare f1 f2 …]
// Défaut : --duration 600 (10 min par scénario), --profile normal.
// Avant/après boucle : --profile realtime,normal,economy.
// Rétro-compat : nombre nu = durée par profil.

const path = require('path');
const os = require('os');
const fs = require('fs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(d));

// ── Aides purs (exportés pour les tests) ──────────────────────────────

// Percentile par interpolation linéaire (convention numpy), p ∈ [0, 1].
function percentile(values, p) {
  if (!values || !values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = p * (s.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

// Temps ps (macOS) : "0:00.35", "1:23.45", "1-02:03:04" (jours-) → ms.
function parsePsTime(s) {
  let str = String(s).trim();
  let days = 0;
  const dash = str.indexOf('-');
  if (dash > 0) { days = Number(str.slice(0, dash)) || 0; str = str.slice(dash + 1); }
  const parts = str.split(':').map(Number);
  let sec = 0;
  if (parts.length >= 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) sec = parts[0] * 60 + parts[1];
  else sec = parts[0] || 0;
  return (days * 86400 + sec) * 1000;
}

// Ligne /proc/<pid>/stat → { pid, comm, ppid, cpuMs }.
// utime/stime en ticks d'horloge (CLK_TCK = 100, universel sur Linux).
// comm entre parenthèses peut contenir des espaces → lastIndexOf(')').
function parseProcStat(line) {
  const open = line.indexOf('('), close = line.lastIndexOf(')');
  if (open < 0 || close < 0) return null;
  const rest = line.slice(close + 1).trim().split(/\s+/);
  if (rest.length < 13) return null;
  return {
    pid: Number(line.slice(0, open).trim()),
    comm: line.slice(open + 1, close),
    ppid: Number(rest[1]),
    cpuMs: (Number(rest[11]) + Number(rest[12])) * 10
  };
}

// Commande → nom de processus (1er token sans guillemets, basename, minuscules).
function cmdName(cmdOrFile) {
  const s = String(cmdOrFile || '').trim();
  const first = s.split(/\s+/)[0] || '?';
  const unquoted = first.replace(/^["']+/, '').replace(/["']+$/, '');
  return (unquoted.split(/[\\/]/).pop() || unquoted).toLowerCase();
}

// Détection de timeout exec/spawn : enfant tué, signal sans code, code ou message.
function isTimeoutError(err) {
  if (!err) return false;
  if (err.killed === true) return true;
  if (err.signal && err.code === null) return true;
  if (err.code === 'ETIMEDOUT') return true;
  return /timeout|ETIMEDOUT/i.test(String(err.message || ''));
}

// Taux de hits d'un cache (%): 1 - reads/runs, borné [0, 100]. runs = 0 → null.
function cacheHitPct(reads, runs) {
  if (!runs) return null;
  return Math.max(0, Math.min(100, Math.round(100 * (1 - reads / runs))));
}

// Agrégation des samples JSONL du sampler d'arbre.
function aggregateTreeSamples(samples) {
  const agg = { samples: samples.length, cpuMs: 0, rssPeakKb: 0, rssSumKb: 0, children: {} };
  for (const s of samples) {
    agg.cpuMs += s.treeCpuMs || 0;
    agg.rssPeakKb = Math.max(agg.rssPeakKb, s.treeRssKb || 0);
    agg.rssSumKb += s.treeRssKb || 0;
    for (const [nm, c] of Object.entries(s.children || {})) {
      const b = agg.children[nm] || (agg.children[nm] = { cpuMs: 0, n: 0 });
      b.cpuMs += c.cpuMs || 0;
      b.n += c.n || 0;
    }
  }
  agg.cpuMs = Math.round(agg.cpuMs);
  agg.rssAvgKb = agg.samples ? Math.round(agg.rssSumKb / agg.samples) : 0;
  return agg;
}

function readTreeSamples(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return txt.split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

// Arguments CLI. Nombre nu = durée (rétro-compat ancien usage).
function parseArgs(argv) {
  const o = {
    duration: 600, profiles: ['normal'], phases: [1, 2, 3],
    scenario: 'ad-hoc', label: '',
    resultsDir: path.join(__dirname, '..', 'results'), compare: []
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--duration') o.duration = Math.max(10, Number(next()) || 600);
    else if (a === '--profile') o.profiles = String(next() || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--phases') o.phases = String(next() || '').split(',').map(Number).filter(n => n >= 1 && n <= 3);
    else if (a === '--scenario') o.scenario = String(next() || 'ad-hoc');
    else if (a === '--label') o.label = String(next() || '');
    else if (a === '--results-dir') o.resultsDir = path.resolve(String(next() || o.resultsDir));
    else if (a === '--compare') { o.compare = argv.slice(i + 1).filter(x => x && !x.startsWith('--')); break; }
    else if (/^\d+$/.test(a)) o.duration = Math.max(10, Number(a));
  }
  if (!o.profiles.length) o.profiles = ['normal'];
  return o;
}

// ── Instrumentation des processus enfants ─────────────────────────────
// Emballe les entrées de child_process (execFile/execSync/spawn/spawnSync).
// `exec` n'est PAS patché : node l'implémente via `module.exports.execFile`
// (vérifié sur node 22) — les appels exec sont donc comptés une fois, via
// execFile, sans double comptage.
// Le patch doit être posé AVANT de require les collecteurs : les libs de
// systeminformation destructurent exec au chargement.
// Le sampler compagnon est exclu (il ne fait pas partie de Pulsus).
const SAMPLER_RE = /perf-baseline-sampler/;

function createChildInstrument() {
  const stats = { total: 0, timeouts: 0, errors: 0, byCmd: {} };
  function reset() { stats.total = 0; stats.timeouts = 0; stats.errors = 0; stats.byCmd = {}; }
  function record(nm, t0, err) {
    const dur = Date.now() - t0;
    stats.total++;
    const b = stats.byCmd[nm] || (stats.byCmd[nm] = { n: 0, ms: 0, max: 0, timeouts: 0, errors: 0 });
    b.n++; b.ms += dur;
    if (dur > b.max) b.max = dur;
    if (err) {
      b.errors++; stats.errors++;
      if (isTimeoutError(err)) { b.timeouts++; stats.timeouts++; }
    }
  }
  // Comptage sans callback : sur les événements du child.
  function trackChild(child, nm, t0) {
    let done = false;
    const fin = err => { if (!done) { done = true; record(nm, t0, err); } };
    if (child && typeof child.once === 'function') {
      child.once('exit', (code, signal) => fin(
        code === 0 && !signal ? null
          : Object.assign(new Error(`exit ${code}/${signal}`), { code, signal })));
      child.once('error', fin);
    }
    return child;
  }
  function patch(cp) {
    const oExecSync = cp.execSync, oExecFile = cp.execFile,
      oExecFileSync = cp.execFileSync, oSpawn = cp.spawn, oSpawnSync = cp.spawnSync;
    // execFile : transparent sur TOUTES les formes d'arguments — le callback
    // (dernier argument fonction) est remplacé par un compteur, le reste est
    // transmis tel quel (node's exec appelle execFile(file, options, callback)).
    cp.execFile = function (file, ...rest) {
      if (SAMPLER_RE.test(String(file))) return oExecFile.apply(this, [file, ...rest]);
      const t0 = Date.now(), nm = cmdName(file);
      let cbIdx = -1;
      for (let i = rest.length - 1; i >= 0; i--) {
        if (typeof rest[i] === 'function') { cbIdx = i; break; }
      }
      if (cbIdx >= 0) {
        const cb = rest[cbIdx];
        const wrapped = (...a) => { record(nm, t0, a[0]); cb(...a); };
        const args = [...rest];
        args[cbIdx] = wrapped;
        return oExecFile.apply(this, [file, ...args]);
      }
      return trackChild(oExecFile.apply(this, [file, ...rest]), nm, t0);
    };
    cp.execSync = function (cmd) {
      if (SAMPLER_RE.test(String(cmd))) return oExecSync.apply(this, arguments);
      const t0 = Date.now(), nm = cmdName(cmd);
      try { const r = oExecSync.apply(this, arguments); record(nm, t0, null); return r; }
      catch (e) { record(nm, t0, e); throw e; }
    };
    cp.execFileSync = function (file) {
      if (SAMPLER_RE.test(String(file))) return oExecFileSync.apply(this, arguments);
      const t0 = Date.now(), nm = cmdName(file);
      try { const r = oExecFileSync.apply(this, arguments); record(nm, t0, null); return r; }
      catch (e) { record(nm, t0, e); throw e; }
    };
    cp.spawn = function (file, args, opts) {
      const flat = String(file) + ' ' + (Array.isArray(args) ? args.join(' ') : '');
      if (SAMPLER_RE.test(flat)) return oSpawn.apply(this, arguments);
      const t0 = Date.now(), nm = cmdName(file);
      const child = oSpawn.apply(this, arguments);
      return trackChild(child, nm, t0);
    };
    cp.spawnSync = function (file) {
      if (SAMPLER_RE.test(String(file))) return oSpawnSync.apply(this, arguments);
      const t0 = Date.now(), nm = cmdName(file);
      const r = oSpawnSync.apply(this, arguments);
      record(nm, t0, r.error || (r.status !== 0 || r.signal
        ? Object.assign(new Error(`exit ${r.status}/${r.signal}`), { code: r.status, signal: r.signal })
        : null));
      return r;
    };
  }
  return { stats, reset, patch };
}

// ── Sampler d'arbre de processus ──────────────────────────────────────
function treeIntervalMs() {
  if (process.platform === 'linux') return 100;
  if (process.platform === 'darwin') return 500;
  return 2000;
}
function treeMethod() {
  if (process.platform === 'linux') return 'scan /proc, 100 ms';
  if (process.platform === 'darwin') return 'ps, 500 ms (enfants courts possiblement manqués)';
  return 'Get-CimInstance Win32_Process, 2 s';
}

// ── Snapshot d'environnement (auto-description du scénario) ───────────
function probeOnline() {
  return new Promise(resolve => {
    let done = false;
    const fin = v => { if (!done) { done = true; resolve(v); } };
    try {
      const req = require('https').get('https://clients3.google.com/generate_204', { timeout: 3000 },
        res => { req.destroy(); fin(res.statusCode === 204); });
      req.on('timeout', () => { req.destroy(); fin(false); });
      req.on('error', () => fin(false));
    } catch { fin(false); }
    setTimeout(() => fin(false), 4000);
  });
}
function tryExec(execSync, cmd, map) {
  try { return map(execSync(cmd, { timeout: 3000, windowsHide: true }).toString()); }
  catch { return null; }
}
async function envSnapshot(cp) {
  const snap = {
    platform: process.platform, arch: os.arch(), hostname: os.hostname(),
    cpus: os.cpus().length, totalMemMb: Math.round(os.totalmem() / 1048576)
  };
  snap.online = await probeOnline();
  snap.dockerContainers = tryExec(cp.execSync, 'docker ps -q',
    out => (out.trim() ? out.trim().split('\n').length : 0));
  const vbox = tryExec(cp.execSync, 'VBoxManage list runningvms',
    out => (out.trim() ? out.trim().split('\n').length : 0));
  snap.vmsRunning = vbox != null
    ? vbox
    : tryExec(cp.execSync, 'virsh list --name',
      out => (out.trim() ? out.trim().split('\n').filter(Boolean).length : 0));
  return snap;
}

// ── Benchmark ─────────────────────────────────────────────────────────
async function runBenchmark(opts) {
  const t0start = Date.now();
  // Mock electron avant tout require de module main (config/logger/collectors).
  const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-baseline-'));
  require.cache[require.resolve('electron')] = {
    id: 'electron', filename: 'electron.js', loaded: true,
    exports: { app: { getPath: () => fakeUserData } }
  };
  // Instrumentation subprocess AVANT systeminformation (ses libs
  // destructurent exec au chargement — le patch doit précéder).
  const cp = require('child_process');
  const childInstr = createChildInstrument();
  childInstr.patch(cp);

  const collectors = require('../src/main/collectors');
  const network = require('../src/main/collectors/network');
  const history = require('../src/main/history');

  // Proxy de mesure par collecteur : le scheduler lit m.collector à chaque
  // tick — l'échange est transparent. La référence réelle est conservée pour
  // les compteurs internes (getCallCount, _statsSourceState).
  const real = {};
  const dur = {};
  for (const [nm, m] of Object.entries(collectors.MODULES)) {
    const orig = m.collector;
    real[nm] = orig;
    dur[nm] = { times: [], timeouts: 0 };
    m.collector = {
      name: orig.name || nm,
      configure: typeof orig.configure === 'function' ? cfg => orig.configure(cfg) : undefined,
      collect: async () => {
        const t0 = Date.now();
        try { return await orig.collect(); }
        finally {
          const d = Date.now() - t0;
          dur[nm].times.push(d);
          if (d >= 8000) dur[nm].timeouts++; // budget module du scheduler
        }
      }
    };
  }
  function resetDurations() { for (const k of Object.keys(dur)) { dur[k].times = []; dur[k].timeouts = 0; } }
  function allEnabled() { return Object.fromEntries(Object.keys(collectors.MODULES).map(k => [k, true])); }
  function resetStats() {
    for (const m of Object.values(collectors.MODULES)) {
      m.runs = 0; m.lastMs = null; m.avgMs = null; m.failStreak = 0; m.last = 0;
    }
  }

  console.log(`pulsus perf-baseline — ${os.hostname()} (${os.platform()} ${os.arch()}, node ${process.version})`);
  console.log(`scénario: ${opts.scenario}${opts.label ? ` — ${opts.label}` : ''} ; durée/profil: ${opts.duration} s ; profils: ${opts.profiles.join(',')}`);

  // Phase 0 — snapshot d'environnement (auto-description du scénario).
  const env = await envSnapshot(cp);
  childInstr.reset(); // les sondes d'env sont exclues des stats de phase
  console.log(`env: online=${env.online} docker=${env.dockerContainers} vms=${env.vmsRunning} cpus=${env.cpus} mem=${env.totalMemMb}Mo`);

  // Phase 1 — coût d'exécution par collecteur.
  let phase1 = [];
  if (opts.phases.includes(1)) {
    console.log('\n== Phase 1 — coût d\'exécution par collecteur (3 passes) ==');
    console.log('module         min      avg      max   (ms)');
    for (const [name, m] of Object.entries(collectors.MODULES)) {
      const times = [];
      for (let i = 0; i < 3; i++) {
        const t0 = process.hrtime.bigint();
        try { await m.collector.collect(); } catch { /* best effort */ }
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      const min = Math.min(...times), max = Math.max(...times);
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      phase1.push({ name, min, avg, max });
      console.log(`${name.padEnd(12)} ${fmt(min).padStart(7)} ${fmt(avg).padStart(8)} ${fmt(max).padStart(8)}`);
    }
    childInstr.reset(); // les appels subprocess de la phase 1 hors stats phase 2
  }

  // Suivi de l'état de la source réseau (transitions + temps passé).
  function startSourcePoll() {
    const st = { cur: null, since: Date.now(), transitions: 0, dwell: {}, chain: [], fallbackPct: 0 };
    try { st.chain = real.network._statsChain ? real.network._statsChain() : []; } catch { /* indispo */ }
    const timer = setInterval(() => {
      let s;
      try { s = real.network._statsSourceState(); } catch { return; }
      if (!s || !s.name || s.name === st.cur) return;
      if (st.cur) st.dwell[st.cur] = (st.dwell[st.cur] || 0) + (Date.now() - st.since);
      st.transitions++;
      st.cur = s.name; st.since = Date.now();
    }, 500);
    return {
      st,
      stop() {
        clearInterval(timer);
        if (st.cur) st.dwell[st.cur] = (st.dwell[st.cur] || 0) + (Date.now() - st.since);
        const total = Object.values(st.dwell).reduce((a, b) => a + b, 0);
        const primary = st.chain[0];
        st.fallbackPct = primary && total > 0
          ? Math.max(0, Math.round(100 - ((st.dwell[primary] || 0) / total) * 100))
          : 0;
        return st;
      }
    };
  }

  // Phase 2 — surcoût de boucle par profil, métriques complètes.
  async function phase2(profile) {
    collectors.applyProfile(profile);
    resetStats(); resetDurations(); childInstr.reset();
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
    let rssPeak = rss0, rssSum = 0, rssN = 0;
    const rssTimer = setInterval(() => {
      const r = process.memoryUsage().rss;
      if (r > rssPeak) rssPeak = r;
      rssSum += r; rssN++;
    }, 1000);
    const src = startSourcePoll();
    const treeFile = path.join(fakeUserData, `tree-${profile}.jsonl`);
    const sampler = cp.spawn(process.execPath,
      [path.join(__dirname, 'perf-baseline-sampler.js'), String(process.pid), String(treeIntervalMs()), treeFile],
      { stdio: 'ignore' });

    const t0 = Date.now();
    await sleep(opts.duration * 1000);
    const wall = Date.now() - t0;
    clearInterval(rssTimer);
    const cpu1 = process.cpuUsage(cpu0);
    const rss1 = process.memoryUsage().rss;
    sampler.kill();
    await sleep(150); // laisse le sampler écrire son dernier sample avant exit
    const srcState = src.stop();
    collectors.stop();
    const after = collectors.getStats();
    const tree = aggregateTreeSamples(readTreeSamples(treeFile));

    const cpuMs = (cpu1.user + cpu1.system) / 1000;
    const cpuPct = (cpuMs / wall) * 100;
    const treeCpuPct = wall > 0 ? (tree.cpuMs / wall) * 100 : 0;
    const winSec = Math.ceil(wall / 1000) + 2;
    const samples = history.series(hostname, 'cpu', winSec).length;
    const runs = {};
    for (const k of Object.keys(collectors.MODULES)) runs[k] = after[k].runs - (before[k] ? before[k].runs : 0);

    // Durées par collecteur : avg / P95 / max / timeouts.
    const mods = {};
    for (const [nm, d] of Object.entries(dur)) {
      const times = d.times;
      mods[nm] = {
        runs: times.length,
        avgMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
        p95Ms: times.length ? Math.round(percentile(times, 0.95)) : null,
        maxMs: times.length ? Math.round(Math.max(...times)) : null,
        timeouts: d.timeouts
      };
    }

    // Enfants subprocess, WAN, taux de hits des caches.
    const children = JSON.parse(JSON.stringify(childInstr.stats));
    const nc1 = network.getCallCount();
    const dc = {};
    for (const k of Object.keys(nc1)) dc[k] = nc1[k] - (nc0[k] || 0);
    const vmsChildCalls = ['vboxmanage', 'virsh', 'docker'].reduce((a, c) => a + (children.byCmd[c] ? children.byCmd[c].n : 0), 0);
    const cache = {
      stats: cacheHitPct(dc.stats, runs.network),
      ifaces: cacheHitPct(dc.ifaces, runs.network),
      gateway: cacheHitPct(dc.gateway, runs.network),
      routes: cacheHitPct(dc.routes, runs.network),
      vms: cacheHitPct(vmsChildCalls, runs.vms)
    };

    console.log(`\n-- profil ${profile} — ${Math.round(wall / 1000)} s de collecte --`);
    console.log(`CPU node        : ${fmt(cpuMs, 0)} ms sur ${Math.round(wall / 1000)} s = ${fmt(cpuPct, 2)} % d'un core`);
    console.log(`CPU arbre proc. : ${fmt(tree.cpuMs, 0)} ms = ${fmt(treeCpuPct, 2)} % d'un core (${tree.samples} samples, ${treeMethod()})`);
    console.log(`enfants         : ${children.total} appel(s), ${children.timeouts} timeout(s), ${children.errors} erreur(s) — ${Object.entries(children.byCmd).map(([c, b]) => `${c}=${b.n}`).join(' ') || 'aucun'}`);
    console.log(`RSS node        : ${fmt(rss0 / 1048576)} → ${fmt(rssPeak / 1048576)} Mo pic (Δ ${fmt((rss1 - rss0) / 1048576)} Mo)`);
    console.log(`RSS arbre       : pic ${fmt(tree.rssPeakKb / 1024)} Mo, moy ${fmt(tree.rssAvgKb / 1024)} Mo`);
    console.log(`ticks/snapshots : ${snapshots} ; samples history (cpu) : ${samples}`);
    console.log(`runs/module     : ${Object.entries(runs).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    console.log('collecteur      avg ms    P95 ms    max ms  timeouts');
    for (const [nm, s] of Object.entries(mods)) {
      console.log(`${nm.padEnd(13)} ${String(s.avgMs == null ? '—' : s.avgMs).padStart(7)} ${String(s.p95Ms == null ? '—' : s.p95Ms).padStart(9)} ${String(s.maxMs == null ? '—' : s.maxMs).padStart(8)} ${String(s.timeouts).padStart(9)}`);
    }
    console.log(`requêtes WAN    : ${dc.wan} (cache interne 1 h)`);
    console.log(`cache hits      : stats=${cache.stats}% ifaces=${cache.ifaces}% gateway=${cache.gateway}% routes=${cache.routes}% ; vms=${cache.vms}%`);
    console.log(`source réseau   : ${srcState.cur || '?'} — ${srcState.transitions} transition(s), fallback ${srcState.fallbackPct}% du temps (chaîne: ${srcState.chain.join(' → ') || '?'})`);
    const slow = Object.entries(after).filter(([, s]) => s.avgMs != null && s.avgMs >= 100)
      .map(([k, s]) => `${k} avg=${fmt(s.avgMs, 0)}ms`);
    if (slow.length) console.log(`collecteurs lents (avg EWMA scheduler ≥ 100 ms) : ${slow.join(', ')}`);

    return {
      profile, wall, cpuMs, cpuPct, treeCpuPct,
      rssPeakMb: rssPeak / 1048576, rssAvgMb: rssN ? (rssSum / rssN) / 1048576 : null,
      snapshots, samples, runs, netCalls: dc, mods, children, cache,
      statsSource: srcState, tree
    };
  }

  // Phase 3 — backoff en action.
  async function phase3() {
    console.log('\n== Phase 3 — backoff en action (collecteur en échec) ==');
    collectors.applyProfile('normal');
    resetStats();
    let ticks = 0;
    const rows = [];
    const cpu = collectors.MODULES.cpu;
    const original = cpu.collector;
    cpu.collector = { name: 'cpu', collect: async () => { throw new Error('simulated failure'); } };
    collectors.start(() => ticks++, { cpu: true });
    const t0 = Date.now();
    let lastStreak = 0;
    while (Date.now() - t0 < 12000) {
      await sleep(1000);
      const s = cpu.failStreak;
      if (s !== lastStreak) { rows.push({ t: Date.now() - t0, streak: s, runs: cpu.runs }); lastStreak = s; }
    }
    collectors.stop();
    cpu.collector = original;
    console.log('t(s)  failStreak  runs');
    for (const r of rows) console.log(`${String(Math.round(r.t / 1000)).padStart(3)}  ${String(r.streak).padStart(9)}  ${String(r.runs).padStart(5)}`);
    console.log('→ après 3 échecs, le module passe en backoff ×2 puis ×4 (plafonné 5 min)');
  }

  const profileResults = {};
  for (const profile of opts.profiles) {
    if (opts.phases.includes(2)) {
      // eslint-disable-next-line no-await-in-loop
      const r = await phase2(profile);
      profileResults[profile] = r;
    }
  }

  if (opts.phases.includes(3)) await phase3();

  console.log('\n== Synthèse ==');
  console.log('profil    node CPU%  arbre CPU%  CPU ms node  ms arbre  enfants  snapshots  samples');
  for (const r of Object.values(profileResults)) {
    console.log(`${r.profile.padEnd(9)} ${fmt(r.cpuPct, 2).padStart(9)} ${fmt(r.treeCpuPct, 2).padStart(11)} ${fmt(r.cpuMs, 0).padStart(11)} ${fmt(r.tree.cpuMs, 0).padStart(9)} ${String(r.children.total).padStart(8)} ${String(r.snapshots).padStart(10)} ${String(r.samples).padStart(8)}`);
  }

  // Résultats JSON — comparaison inter-scénarios : --compare f1 f2…
  const pkg = require('../package.json');
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(opts.resultsDir, `pulsus-baseline-${opts.scenario}-${os.hostname()}-${ts}.json`);
  const result = {
    meta: {
      tool: 'perf-baseline', version: pkg.version, scenario: opts.scenario, label: opts.label,
      host: os.hostname(), platform: os.platform(), arch: os.arch(), cpus: env.cpus,
      nodeVersion: process.version, startedAt: new Date(t0start).toISOString(),
      durationS: opts.duration, profiles: opts.profiles, phases: opts.phases, env
    },
    phase1, profiles: profileResults
  };
  fs.mkdirSync(opts.resultsDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log(`\nrésultats: ${file}`);
  fs.rmSync(fakeUserData, { recursive: true, force: true });
}

// ── Mode comparaison ──────────────────────────────────────────────────
function compareMode(files) {
  console.log('scénario        hôte    online docker vms  profil   nodeCPU% arbreCPU% enfants timeouts  pire P95');
  for (const f of files) {
    let r;
    try { r = JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { console.log(`${f}: illisible (${e.message})`); continue; }
    const prof = Object.entries(r.profiles || {})[0];
    const p = prof ? prof[1] : null;
    const env = (r.meta && r.meta.env) || {};
    const timeouts = p
      ? Object.values(p.mods || {}).reduce((a, m) => a + (m.timeouts || 0), 0) + (p.children ? p.children.timeouts : 0)
      : null;
    const worst = p && p.mods
      ? Object.entries(p.mods).sort((a, b) => (b[1].p95Ms || 0) - (a[1].p95Ms || 0)).slice(0, 3)
        .map(([k, m]) => `${k} p95=${m.p95Ms}ms`).join(', ')
      : '';
    console.log([
      String(r.meta ? r.meta.scenario : '?').slice(0, 14).padEnd(14),
      String(env.hostname || '?').slice(0, 7).padEnd(7),
      String(env.online).padEnd(6),
      String(env.dockerContainers).padEnd(6),
      String(env.vmsRunning).padEnd(5),
      String(prof ? prof[0] : '?').padEnd(7),
      fmt(p ? p.cpuPct : null, 2).padStart(8),
      fmt(p ? p.treeCpuPct : null, 2).padStart(8),
      String(p ? p.children.total : '—').padStart(7),
      String(timeouts == null ? '—' : timeouts).padStart(8),
      worst
    ].join(' '));
  }
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare.length) compareMode(opts.compare);
  else runBenchmark(opts).catch(e => { console.error(e); process.exit(1); });
}

module.exports = {
  _internal: {
    percentile, parsePsTime, parseProcStat, cmdName, isTimeoutError,
    cacheHitPct, aggregateTreeSamples, readTreeSamples, parseArgs,
    createChildInstrument
  }
};