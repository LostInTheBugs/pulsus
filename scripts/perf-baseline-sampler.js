'use strict';
// Sampler d'arbre de processus — processus compagnon de scripts/perf-baseline.js.
// Pourquoi un processus séparé : les collecteurs appellent execSync (bloquant),
// la boucle d'évènements du process mesuré est figée pendant les appels
// subprocess — un sampler in-process manquerait exactement les périodes qu'on
// veut mesurer.
//
// Arbre depuis le PID racine ; delta de CPU cumulé par échantillon.
// Sources par plateforme :
//   linux : /proc/<pid>/stat + statm — intervalle 100 ms (les enfants > 100 ms
//           sont attrapés quasi-exhaustivement)
//   darwin: `ps -axo pid=,ppid=,time=,rss=,command=` — 500 ms (les enfants
//           très courts peuvent passer entre deux samples : sous-comptage)
//   win32 : PowerShell Get-CimInstance Win32_Process — 2 s (démarrage de
//           PowerShell ~200-500 ms, hors arbre mais bruit système ajouté)
// Le sampler est EXCLU de la comptabilité de l'arbre : il est lui-même un
// enfant du process mesuré et sa propre CPU ne doit pas polluer la mesure.
//
// Usage : node perf-baseline-sampler.js <rootPid> <intervalMs> <outFile.jsonl>
// Sortie : une ligne JSON par échantillon
//   { t, treeCpuMs, treeRssKb, children: { <nom>: { cpuMs, n } } }
// treeCpuMs = somme des deltas CPU (ms) des processus de l'arbre depuis le
// sample précédent ; le premier sample est une référence (delta 0, la CPU
// antérieure au run n'est pas comptée).

const fs = require('fs');
const { execFileSync } = require('child_process');
const { parsePsTime } = require('./perf-baseline')._internal;

const [, , rootPidArg, intervalArg, outFile] = process.argv;
const ROOT = Number(rootPidArg);
const INTERVAL = Math.max(50, Number(intervalArg) || 500);
const SELF = 'perf-baseline-sampler'; // exclu de la comptabilité de l'arbre
const HZ = 100;    // ticks d'horloge Linux par seconde (CLK_TCK, universel)
const PAGE = 4096; // taille de page Linux (octets)

// Arbre BFS depuis ROOT sur la table { pid → processus }.
function treeFrom(all) {
  const byParent = new Map();
  for (const p of all.values()) {
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, []);
    byParent.get(p.ppid).push(p);
  }
  const tree = [];
  const queue = [ROOT];
  const seen = new Set();
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = all.get(pid);
    if (!p) continue;
    tree.push(p);
    for (const c of byParent.get(pid) || []) queue.push(c.pid);
  }
  return tree;
}

function linuxTree() {
  const all = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let stat, statm, cmd;
    try {
      stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      statm = fs.readFileSync(`/proc/${d}/statm`, 'utf8');
      cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8');
    } catch { continue; } // processus disparu entre le readdir et la lecture
    const open = stat.indexOf('('), close = stat.lastIndexOf(')');
    if (open < 0 || close < 0) continue;
    const rest = stat.slice(close + 1).trim().split(/\s+/);
    if (rest.length < 13) continue;
    if (cmd.includes(SELF)) continue;
    all.set(Number(d), {
      pid: Number(d),
      ppid: Number(rest[1]),
      name: stat.slice(open + 1, close),
      cpuMs: (Number(rest[11]) + Number(rest[12])) * 1000 / HZ,
      rssKb: Number(statm.split(/\s+/)[1]) * PAGE / 1024
    });
  }
  return treeFrom(all);
}

function macTree() {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,time=,rss=,command='], { encoding: 'utf8', timeout: 4000 });
  const all = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    if (m[5].includes(SELF)) continue;
    const args = m[5].trim().split(/\s+/);
    all.set(Number(m[1]), {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      name: (args[0] || '?').split('/').pop(),
      cpuMs: parsePsTime(m[3]),
      rssKb: Number(m[4])
    });
  }
  return treeFrom(all);
}

function winTree() {
  const script = 'Get-CimInstance Win32_Process | ForEach-Object { ' +
    '"$($_.ProcessId);$($_.ParentProcessId);$($_.UserModeTime);$($_.KernelModeTime);$($_.WorkingSetSize);$($_.Name);$($_.CommandLine)" }';
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 8000 });
  const all = new Map();
  for (const line of out.split('\n')) {
    const f = line.trim().split(';');
    if (f.length < 6) continue;
    const pid = Number(f[0]);
    if (!pid) continue;
    const cmdline = f.slice(6).join(';') || '';
    if (cmdline.includes(SELF)) continue;
    all.set(pid, {
      pid,
      ppid: Number(f[1]),
      name: f[5],
      cpuMs: (Number(f[2]) + Number(f[3])) / 10000, // ticks 100 ns → ms
      rssKb: Number(f[4]) / 1024
    });
  }
  return treeFrom(all);
}

const treeFn = process.platform === 'linux' ? linuxTree : process.platform === 'darwin' ? macTree : winTree;

let prev = null; // Map pid → cpuMs cumulée (null = premier sample : référence)
function sample() {
  let tree;
  try { tree = treeFn(); } catch { return; } // échec ps/powershell : sample manquant
  let cpuMs = 0, rssKb = 0;
  const children = {};
  for (const p of tree) {
    const before = prev ? prev.get(p.pid) : undefined;
    // Premier sample : référence (delta 0). Pid inconnu après : processus né
    // depuis le sample précédent → sa cumulée est sa CPU depuis naissance.
    const delta = before === undefined ? (prev ? p.cpuMs : 0) : Math.max(0, p.cpuMs - before);
    cpuMs += delta;
    rssKb += p.rssKb;
    const b = children[p.name] || (children[p.name] = { cpuMs: 0, n: 0 });
    b.cpuMs += delta;
    b.n += 1;
  }
  fs.appendFileSync(outFile, JSON.stringify({
    t: Date.now(),
    treeCpuMs: Math.round(cpuMs * 10) / 10,
    treeRssKb: Math.round(rssKb),
    children
  }) + '\n');
  prev = new Map(tree.map(p => [p.pid, p.cpuMs]));
}

if (!ROOT || !outFile) {
  console.error('usage: perf-baseline-sampler.js <rootPid> <intervalMs> <outFile.jsonl>');
  process.exit(2);
}
sample();
setInterval(sample, INTERVAL);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));