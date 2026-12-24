'use strict';
// Tests des aides purs de scripts/perf-baseline.js (sans Electron, sans
// subprocess réel, sans réseau) : percentile, parsing temps ps/proc, noms de
// commandes, détection de timeout, taux de hits cache, agrégation arbre,
// arguments CLI, instrumentation child_process.

const { _internal: H } = require('./perf-baseline');

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
}

// ── percentile (interpolation linéaire, convention numpy) ─────────────
t('percentile p95 [1..5] = 4.8', H.percentile([1, 2, 3, 4, 5], 0.95) === 4.8);
t('percentile p50 [1..5] = 3', H.percentile([1, 2, 3, 4, 5], 0.5) === 3);
t('percentile p0 = min', H.percentile([3, 1, 2], 0) === 1);
t('percentile p1 = max', H.percentile([3, 1, 2], 1) === 3);
t('percentile vide = null', H.percentile([], 0.95) === null);
t('percentile singleton', H.percentile([7], 0.95) === 7);
t('percentile non trié', H.percentile([5, 1, 3, 2, 4], 0.5) === 3);

// ── parsePsTime (macOS) ───────────────────────────────────────────────
t('psTime 0:00.35 = 350 ms', H.parsePsTime('0:00.35') === 350);
t('psTime 1:23.45 = 83450 ms', H.parsePsTime('1:23.45') === 83450);
t('psTime avec jours', H.parsePsTime('1-02:03:04') === (86400 + 7200 + 180 + 4) * 1000);
t('psTime 0:00 = 0', H.parsePsTime('0:00') === 0);

// ── parseProcStat (linux) ─────────────────────────────────────────────
const statLine = '1234 (my proc) S 567 1234 0 0 -1 1077936128 500 0 0 0 42 13 0 0 20 0 3 0 987654 12345678 456 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0';
const ps = H.parseProcStat(statLine);
t('procStat pid', ps != null && ps.pid === 1234);
t('procStat comm avec espaces', ps != null && ps.comm === 'my proc');
t('procStat ppid', ps != null && ps.ppid === 567);
t('procStat cpuMs = (utime+stime)×10', ps != null && ps.cpuMs === (42 + 13) * 10);
t('procStat bruit = null', H.parseProcStat('nope') === null);
t('procStat tronqué = null', H.parseProcStat('1 (x) S 2') === null);

// ── cmdName ───────────────────────────────────────────────────────────
t('cmdName simple', H.cmdName('netstat -e') === 'netstat');
t('cmdName chemin Windows', H.cmdName('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile') === 'powershell.exe');
t('cmdName chemin unix', H.cmdName('/usr/sbin/VBoxManage list vms') === 'vboxmanage');
t('cmdName guillemets', H.cmdName('"docker" ps -q') === 'docker');
t('cmdName vide', H.cmdName('') === '?');

// ── isTimeoutError ────────────────────────────────────────────────────
t('timeout killed', H.isTimeoutError({ killed: true, signal: 'SIGTERM', code: null }) === true);
t('timeout message', H.isTimeoutError(new Error('timeout after 8000ms')) === true);
t('timeout ETIMEDOUT', H.isTimeoutError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })) === true);
t('signal sans code = timeout', H.isTimeoutError({ signal: 'SIGKILL', code: null }) === true);
t('pas timeout erreur ordinaire', H.isTimeoutError(new Error('boom')) === false);
t('pas timeout null', H.isTimeoutError(null) === false);

// ── cacheHitPct ───────────────────────────────────────────────────────
t('cache 5/100 = 95%', H.cacheHitPct(5, 100) === 95);
t('cache 0/50 = 100%', H.cacheHitPct(0, 50) === 100);
t('cache borné à 0', H.cacheHitPct(60, 50) === 0);
t('cache runs=0 = null', H.cacheHitPct(3, 0) === null);

// ── aggregateTreeSamples ──────────────────────────────────────────────
const agg = H.aggregateTreeSamples([
  { t: 1, treeCpuMs: 10, treeRssKb: 1000, children: { node: { cpuMs: 10, n: 1 } } },
  { t: 2, treeCpuMs: 5.5, treeRssKb: 2000, children: { node: { cpuMs: 4, n: 1 }, ps: { cpuMs: 1.5, n: 1 } } }
]);
t('arbre nb samples', agg.samples === 2);
t('arbre cpuMs total', agg.cpuMs === 16); // 15.5 arrondi
t('arbre rss pic', agg.rssPeakKb === 2000);
t('arbre rss moyenne', agg.rssAvgKb === 1500);
t('arbre enfant node', agg.children.node.cpuMs === 14 && agg.children.node.n === 2);
t('arbre enfant ps', agg.children.ps.cpuMs === 1.5 && agg.children.ps.n === 1);
t('arbre vide', H.aggregateTreeSamples([]).samples === 0);

// ── parseArgs ─────────────────────────────────────────────────────────
const d = H.parseArgs([]);
t('args défaut durée 600', d.duration === 600);
t('args défaut profil normal', d.profiles.join(',') === 'normal');
t('args défaut scénario ad-hoc', d.scenario === 'ad-hoc');
t('args défaut phases 1,2,3', d.phases.join(',') === '1,2,3');
const a1 = H.parseArgs(['--duration', '30', '--profile', 'realtime,economy', '--scenario', 'docker-active', '--label', 'test']);
t('args durée', a1.duration === 30);
t('args profils', a1.profiles.join(',') === 'realtime,economy');
t('args scénario', a1.scenario === 'docker-active');
t('args label', a1.label === 'test');
const a2 = H.parseArgs(['45']);
t('args nombre nu = durée (rétro-compat)', a2.duration === 45);
const a3 = H.parseArgs(['--compare', 'a.json', 'b.json']);
t('args compare', a3.compare.join(',') === 'a.json,b.json');
const a4 = H.parseArgs(['--duration', '5']);
t('args durée plancher 10 s', a4.duration === 10);

// ── createChildInstrument (faux child_process) ────────────────────────
// exec n'est plus patché (node le route via execFile) — on teste les formes
// d'arguments d'execFile, execSync, spawn, spawnSync, et l'exclusion sampler.
const fakeCp = {};
fakeCp.execFile = (file, ...rest) => {
  const cb = rest[rest.length - 1];
  if (typeof cb === 'function' && String(file).includes('fail')) {
    const e = new Error('timeout after 3000ms');
    e.killed = true; e.signal = 'SIGTERM'; e.code = null;
    cb(e, '', '');
    return;
  }
  if (typeof cb === 'function') { cb(null, 'out', ''); return; }
  // Sans callback : faux child avec événements.
  const child = { once(ev, h) { if (ev === 'exit') setTimeout(() => h(0, null), 0); } };
  return child;
};
fakeCp.execSync = cmd => {
  if (String(cmd).includes('fail')) {
    const e = new Error('timeout after 3000ms');
    e.killed = true; e.signal = 'SIGTERM'; e.code = null;
    throw e;
  }
  return 'ok';
};
fakeCp.execFileSync = fakeCp.execSync;
fakeCp.spawn = (_file, _args) => {
  const child = { once(ev, h) { if (ev === 'exit') setTimeout(() => h(0, null), 0); } };
  return child;
};
fakeCp.spawnSync = () => ({ status: 0, signal: null });

const instr = H.createChildInstrument();
instr.patch(fakeCp);
instr.reset();

// execFile avec callback (forme node exec : file, options, callback).
let got;
fakeCp.execFile('netstat -e', {}, (e, so) => { got = so; });
t('execFile (file, opts, cb) compté', instr.stats.byCmd.netstat && instr.stats.byCmd.netstat.n === 1);
t('execFile callback transparent', got === 'out');

// execFile timeout via callback.
let threw = false;
fakeCp.execFile('VBoxManage fail', {}, (e) => { threw = e != null; });
t('execFile timeout compté', threw && instr.stats.timeouts === 1 && instr.stats.errors === 1);

// execFile sans callback → comptage via événements du child.
const child = fakeCp.execFile('docker', ['ps', '-q']);
t('execFile sans callback retourne le child', child != null && typeof child.once === 'function');

// execSync : succès + timeout.
t('execSync retour transparent', fakeCp.execSync('tasklist') === 'ok');
t('execSync compté', instr.stats.byCmd.tasklist.n === 1);
let threwSync = false;
try { fakeCp.execSync('VBoxManage fail'); } catch { threwSync = true; }
t('execSync timeout compté + rethrow', threwSync && instr.stats.timeouts === 2);

// execFileSync.
t('execFileSync compté', fakeCp.execFileSync('wmic') === 'ok' && instr.stats.byCmd.wmic.n === 1);

// spawn : compté sur exit.
fakeCp.spawn('pgrep', ['pulse']);
// spawnSync : succès.
t('spawnSync compté', fakeCp.spawnSync('netstat', ['-e']) != null && instr.stats.byCmd.netstat.n === 2);

// Exclusion du sampler.
fakeCp.execFile('node /x/perf-baseline-sampler.js 1 100 /tmp/x', {}, () => {});
fakeCp.execSync('node perf-baseline-sampler.js 2 100 /tmp/y');
fakeCp.spawn('node', ['/x/perf-baseline-sampler.js 3 100 /tmp/z']);
t('sampler exclu de la comptabilité',
  instr.stats.byCmd.node === undefined &&
  !('node' in instr.stats.byCmd));
instr.reset();
t('reset vide les stats', instr.stats.total === 0 && Object.keys(instr.stats.byCmd).length === 0);

console.log(`\n${pass}/${pass + fail} tests réussis`);
process.exit(fail ? 1 : 0);