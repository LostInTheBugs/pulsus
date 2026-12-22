'use strict';
// Historique des ressources : buffer circulaire en mémoire, par hôte.
// Chaque échantillon est compact (pas le snapshot entier) :
//   { ts, cpu, cpuSpeed, mem, gpu, netRx, netTx, temp, batt }
// - Slave : enregistre ses propres snapshots (widget en mode courbes)
// - Master : enregistre le sien + ceux reçus des slaves (dashboard)
// Rétention par HORODATAGE : purge de tout ce qui est plus vieux que
// historyMinutes (l'ancienne jauge dérivée de pushIntervalMs jetait la
// moitié des points à 1 Hz de collecte — bug P1 audit 2026.12). Au-delà de
// RAW_WINDOW_MS (30 min), les mesures anciennes sont AGRÉGÉES en moyennes
// par minute (champ `agg`) : la rétention longue garde la courbe à ~1/60 du
// nombre de points au lieu de tronquer l'historique.
// Persisté sur disque (userData/history.json) : chargé au démarrage,
// sauvegardé périodiquement — une écriture a lieu au plus tard 15 s après
// le premier échantillon en attente, jamais repoussée par un flux continu
// (le debounce classique était affamé à 1 échantillon/s) — et explicitement
// via flush() à la fermeture de l'application. Écriture atomique :
// history.json.tmp puis rename (pas de fichier tronqué en cas de crash).

const fs = require('fs');
const path = require('path');
const config = require('./config');

const METRICS = ['cpu', 'cpuSpeed', 'mem', 'gpu', 'netRx', 'netTx', 'temp', 'batt'];
// Modules dont la donnée déclenche un échantillon d'historique. Un snapshot
// n'est enregistré que si au moins un d'entre eux a produit une DONNÉE NEUVE
// (`at` récent) depuis le dernier échantillon — sinon un profil lent
// (économie : tier fast = 5 s) pousse ~5 points identiques par mesure réelle :
// courbes aplaties et buffer/greffe disque inutile.
// (audit perf 2026.12, lot B — « historique échantillonné sur donnée neuve »)
const DATA_MODULES = ['cpu', 'memory', 'network', 'gpu', 'sensors', 'battery'];
const MAX_POINTS = 14400;     // garde-fou mémoire (~4 h @ 1 Hz — au-dessus du
                              // max UI 120 min ; ne mord qu'à une cadence très
                              // supérieure à 1 Hz)
const RAW_WINDOW_MS = 30 * 60000; // données brutes sur les 30 dernières minutes
const AGG_BUCKET_MS = 60000;      // mesures plus anciennes : moyenne par minute
const SAVE_DEBOUNCE_MS = 15000;

let buffers = new Map(); // host -> [sample]
let lastFp = new Map(); // host -> empreinte des données du dernier échantillon (lot B)
let saveTimer = null;

function historyPath() {
  return path.join(path.dirname(config.configPath()), 'history.json');
}

function load() {
  try {
    const raw = fs.readFileSync(historyPath(), 'utf8');
    const data = JSON.parse(raw);
    const win = (config.load().historyMinutes || 30) * 60 * 1000;
    const now = Date.now();
    for (const [host, samples] of Object.entries(data)) {
      if (!Array.isArray(samples)) continue;
      buffers.set(host, samples.filter(s => s && s.ts && now - s.ts <= win).slice(-MAX_POINTS));
    }
  } catch { /* pas de fichier ou corrompu */ }
}

function flush() {
  const tmp = historyPath() + '.tmp';
  try {
    const now = Date.now();
    const out = {};
    // Le disque reçoit la version agrégée (brut récent + moyennes 1 min en
    // deçà) ; le buffer mémoire garde le brut de la fenêtre configurée.
    for (const [host, buf] of buffers) if (buf.length) out[host] = aggregateForWrite(buf, now);
    const dir = path.dirname(historyPath());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, historyPath()); // atomique : l'ancien fichier intact jusqu'au rename
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* déjà absent */ } /* non-fatal */
  }
}

// Une écriture est planifiée au plus tard SAVE_DEBOUNCE_MS après le premier
// échantillon en attente — les samples suivants ne la repoussent PAS (sinon
// un flux continu de collecte la repousse indéfiniment : bug P1 audit 2026.12).
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flush(); }, SAVE_DEBOUNCE_MS);
  if (saveTimer.unref) saveTimer.unref(); // ne retient pas le process ouvert
}

load();

function sampleFrom(snap) {
  const m = snap.modules || {};
  let gpu = null;
  if (m.gpu && m.gpu.ok && m.gpu.controllers && m.gpu.controllers.length) {
    const usages = m.gpu.controllers.map(c => c.utilizationPct).filter(v => v != null);
    if (usages.length) gpu = Math.max(...usages);
  }
  let netRx = null, netTx = null;
  if (m.network && m.network.ok && m.network.interfaces && m.network.interfaces.length) {
    netRx = 0; netTx = 0;
    for (const i of m.network.interfaces) {
      if (i.rxMBs != null) netRx += i.rxMBs;
      if (i.txMBs != null) netTx += i.txMBs;
    }
  }
  const cpu = m.cpu && m.cpu.ok ? m.cpu.usage : null;
  const mem = m.memory && m.memory.ok ? m.memory.usagePct : null;
  const batt = m.battery && m.battery.ok && m.battery.present ? m.battery.percent : null;
  return {
    ts: snap.timestamp || Date.now(),
    cpu,
    cpuSpeed: m.cpu && m.cpu.ok ? (m.cpu.speedLive != null ? m.cpu.speedLive : (m.cpu.speed != null ? m.cpu.speed : null)) : null,
    mem,
    gpu,
    netRx, // 0 est une valeur valide (réseau au repos) — pas de `|| null`
    netTx,
    temp: m.sensors && m.sensors.ok && m.sensors.cpuTemp != null ? m.sensors.cpuTemp : null,
    batt
  };
}

// Version AGRÉGÉE pour l'écriture disque : brut sur les RAW_WINDOW_MS
// dernières minutes, moyennes par minute (champ `agg`) en deçà — les mesures
// anciennes sont conservées, plus seulement tronquées. Les points déjà
// agrégés (rechargés d'un fichier précédent) sont recopiés tels quels.
// Nulls exclus des moyennes : une métrique absente du snapshot ne doit
// jamais devenir 0.
function aggregateForWrite(buf, now) {
  const rawCutoff = now - RAW_WINDOW_MS;
  const out = [];
  let i = 0;
  while (i < buf.length && buf[i].agg) out.push(buf[i++]); // préfixe déjà agrégé
  let j = i;
  while (j < buf.length && buf[j].ts < rawCutoff) j++;
  if (j > i) {
    const buckets = [];
    let st = null;
    for (let k = i; k < j; k++) {
      const s = buf[k];
      const b = Math.floor(s.ts / AGG_BUCKET_MS);
      if (!st || st.b !== b) { st = { b, sums: {}, ns: {} }; buckets.push(st); }
      for (const key of METRICS) {
        const v = s[key];
        if (v != null) {
          st.sums[key] = (st.sums[key] || 0) + v;
          st.ns[key] = (st.ns[key] || 0) + 1;
        }
      }
    }
    for (const x of buckets) {
      const p = { ts: x.b * AGG_BUCKET_MS, agg: true };
      for (const key of METRICS) p[key] = x.ns[key] ? x.sums[key] / x.ns[key] : null;
      out.push(p);
    }
  }
  for (; j < buf.length; j++) out.push(buf[j]); // brut récent
  return out;
}

// Empreinte de la fraîcheur des données d'un snapshot : horodatages `at` des
// modules suivis. Deux snapshots avec la même empreinte = aucune collecte
// nouvelle entre-temps (les ticks 1 s émettent le snapshot même sans données
// neuves) → pas d'échantillon à enregistrer.
function dataFingerprint(snap) {
  const m = (snap && snap.modules) || {};
  return DATA_MODULES.map(k => (m[k] && m[k].at) || 0).join('|');
}

// Enregistre un snapshot dans l'historique de l'hôte donné
function record(host, snap) {
  try {
    if (!config.load().historyEnabled) return;
    // Échantillonnage sur donnée neuve (lot B) : un tick sans collecte
    // nouvelle ne produit pas de point — les courbes reflètent les données,
    // pas la fréquence des ticks.
    const fp = dataFingerprint(snap);
    if (lastFp.get(host) === fp) return;
    lastFp.set(host, fp);
    const now = Date.now();
    const s = sampleFrom(snap);
    let buf = buffers.get(host);
    if (!buf) { buf = []; buffers.set(host, buf); }
    const last = buf[buf.length - 1];
    // déduplication si le snapshot n'a pas bougé (même ts)
    if (last && last.ts === s.ts) return;
    buf.push(s);
    // Rétention par horodatage : purge de tout ce qui est plus vieux que la
    // fenêtre configurée — indépendamment de pushIntervalMs (bug P1 audit
    // 2026.12 : la jauge dérivée de l'intervalle de push jetait la moitié
    // des points collectés à 1 Hz).
    const cutoff = now - (config.load().historyMinutes || 30) * 60000;
    while (buf.length && buf[0].ts < cutoff) buf.shift();
    // Garde-fou mémoire (~4 h @ 1 Hz — au-dessus du max UI 120 min ; ne mord
    // qu'à une cadence très supérieure à 1 Hz)
    while (buf.length > MAX_POINTS) buf.shift();
    scheduleSave();
  } catch { /* non-fatal */ }
}

// Série d'une métrique pour un hôte : [{ ts, v }] dans la fenêtre demandée
function series(host, key, minutes) {
  const buf = buffers.get(host);
  if (!buf) return [];
  const win = (minutes || config.load().historyMinutes || 30) * 60 * 1000;
  const now = Date.now();
  return buf.filter(s => s[key] != null && now - s.ts <= win).map(s => ({ ts: s.ts, v: s[key] }));
}

// Dernier échantillon d'un hôte (pour la barre système)
function last(host) {
  const buf = buffers.get(host);
  return buf && buf.length ? buf[buf.length - 1] : null;
}

function hosts() { return [...buffers.keys()]; }

function reset() { buffers.clear(); lastFp.clear(); }

module.exports = { record, series, last, hosts, reset, sampleFrom, flush, historyPath, dataFingerprint, DATA_MODULES };
