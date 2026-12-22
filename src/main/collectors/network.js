'use strict';
const si = require('systeminformation');
const { exec } = require('child_process');
const { promisify } = require('util');
const execP = promisify(exec);

let wanInfo = null;        // { ip, country, city, isp, fetchedAt } — source temporelle unique du cache 1 h
let wanFails = 0;          // échecs consécutifs → temporisation progressive (30 s → 10 min max)
let wanNextTryAt = 0;      // plus tôt la prochaine tentative (backoff après échec)
let wanInFlight = null;    // une seule requête WAN simultanée (dédup)
let wanCtrl = null;        // AbortController de la requête WAN en cours (interrompable à la désactivation)
let wanEnabled = true;     // désactivable dans les paramètres (revue Fred 2026.12)
let lastWan = null;        // dernière valeur WAN résolue par collect (snapshot non bloquant)
let lastUnknownSig = '';   // signature des interfaces inconnues (garde anti-boucle checkNetChange)
let lastJoinWarnAt = 0;
let lastRawLogAt = 0;
let prevBytes = new Map(); // clé iface -> { rx, tx, at } pour le calcul du débit
let prevNetstat = null;    // { rx, tx, at } pour le repli netstat -e
let lastNetstatAt = 0;
let txBrokenWin = false;   // SentBytes cassé (latch, Windows uniquement)

// --- Sélection de la source de statistiques (revue Fred 2026.12) --------------
// Lancer PowerShell coûte cher pour un widget permanent : une fois une source
// fonctionnelle trouvée, on la conserve STATS_MEMORY_MS sans re-parcourir la
// chaîne. À expiration, la chaîne est re-parcourue depuis la source principale
// (réévaluation périodique) — si elle est réparée, on y revient. Au changement
// de source, les compteurs de référence sont réinitialisés : des compteurs
// différents ne sont pas comparables entre eux, sinon les débits sautent.
const STATS_MEMORY_MS = 300000; // 5 min — durée de validité de la source mémorisée
let statsSourceName = null;     // 'si' | 'netadapter' | 'netstat-e' | 'netstat-ib'
let statsSourceAt = 0;          // instant où la source courante a été mémorisée/reconfirmée
let statsMemoryMs = STATS_MEMORY_MS; // variable seulement pour les tests (_setStatsMemoryMs)

// Chaîne des sources à essayer, par OS :
// - darwin : netstat -ib d'abord (si.networkStats cassé sur macOS 26 — utun
//            seuls) ; systeminformation en secours uniquement, pour ne payer
//            systématiquement le coût des deux méthodes.
// - win32  : systeminformation → Get-NetAdapterStatistics → netstat -e.
// - linux  : systeminformation (lecture directe de /proc/net/dev à étudier
//            plus tard si un benchmark montre que l'optimisation est pertinente).
function statsChain() {
  if (process.platform === 'darwin') return ['netstat-ib', 'si'];
  if (process.platform === 'win32') return ['si', 'netadapter', 'netstat-e'];
  return ['si'];
}

// --- Cadences internes (audit perf 2026.12) ----------------------------------
// network reste officiellement tier fast : les débits ont besoin de 1-2 s.
// Mais ses données n'ont pas toutes la même vitalité — trois cadences internes :
//   fast   : compteurs d'octets + débits → chaque tick (pas de garde)
//   medium : interfaces (+IPv4/IPv6), passerelle par défaut, vitesse lien
//            → 10 s en profil normal ; réutilisées entre deux rafraîchissements
//   slow   : table de routage → 60 s en profil normal (−96,7 % de lectures
//            `ip -4 route` / `route print -4` quand la table ne bouge pas)
//   cache  : IP publique + géo → 1 h (source temporelle unique :
//            wanInfo.fetchedAt ; géographie réutilisée si l'IP ne change
//            pas). WAN hors chemin critique : le snapshot n'attend jamais
//            Internet. Échec → temporisation progressive (30 s → 10 min max)
//            et conservation de la dernière valeur connue.
const DEFAULT_TIERS = { fast: 2000, medium: 10000, slow: 60000 }; // ≈ profil normal
let tierMs = { ...DEFAULT_TIERS };
let metaCache = null;   // { ifaces, defGw, at } — interfaces + passerelle (medium)
let routesCache = null; // { routes, at } — table de routage (slow)

// Intervalles du profil courant, fournis par collectors.applyProfile via
// configure(). Plancher >= 1 s (cohérent avec vms).
function configure(intervals) {
  if (!intervals || typeof intervals !== 'object') return;
  for (const k of ['fast', 'medium', 'slow']) {
    const v = intervals[k];
    if (Number.isFinite(v) && v >= 1000) tierMs[k] = v;
  }
  // Désactivation de la détection WAN (paramètres — revue Fred 2026.12) :
  // plus aucune requête sortante pour l'IP publique. La transition
  // activé → désactivé purge les caches WAN (resetWan) : le snapshot repart
  // vide et les réponses encore en cours sont ignorées à leur arrivée.
  if (typeof intervals.wanEnabled === 'boolean') {
    const wasEnabled = wanEnabled;
    wanEnabled = intervals.wanEnabled;
    if (wasEnabled && !wanEnabled) resetWan();
  }
}

// Compteur d'appels système RÉELS (instrumentation lot E) : chaque incrément
// correspond à une opération qui touche le système ou le réseau. Les tests
// purs remplacent les deps (_setDeps) → les compteurs restent à zéro.
const callCount = { stats: 0, ifaces: 0, gateway: 0, routes: 0, wan: 0, netstat: 0 };

// Sources externes injectables (test) : le harnais les remplace pour compter
// les appels réels sans dépendre du système ni du réseau.
const deps = {
  stats: () => { callCount.stats++; return si.networkStats(); },
  ifaces: () => { callCount.ifaces++; return si.networkInterfaces(); },
  gateway: () => { callCount.gateway++; return si.networkGatewayDefault(); },
  routes: () => { callCount.routes++; return routes(); },
  wan: () => wan(), // wan() a son cache 1 h interne : on compte le fetch réel
  // Sources subprocess (injectables pour les tests — revue Fred 2026.12) :
  adapterStats: () => windowsAdapterStats(), // Windows : Get-NetAdapterStatistics
  netstatE: () => netstatTotals(),           // Windows : netstat -e
  netstatIB: () => netstatIB()               // macOS : netstat -ib
};
function _setDeps(over) { Object.assign(deps, over); }
function getCallCount() { return { ...callCount }; }

// --- Routes (best-effort, per-OS) -------------------------------------------
async function routes() {
  try {
    const { platform } = process;
    let out;
    if (platform === 'win32') out = (await execP('route print -4')).stdout;
    else if (platform === 'darwin') out = (await execP('netstat -rn')).stdout;
    else out = (await execP('ip -4 route')).stdout;
    const lines = out.split('\n').filter(l => l.trim());
    const res = [];
    for (const line of lines) {
      const m = line.match(/^(\S+)\s+(?:via\s+)?(\S+)/);
      if (!m) continue;
      const dst = m[1], gw = m[2];
      if (!gw || gw === 'Iface') continue;
      if (/^(default|0\.0\.0\.0|::|fe80|ff00)/.test(dst)) {
        res.push({ dest: dst, gateway: gw, isDefault: dst === 'default' || dst === '0.0.0.0' || dst === '::/0' });
      }
    }
    return res.slice(0, 20);
  } catch {
    return null; // erreur : routesCached() conserve le cache précédent
  }
}

// --- WAN IP + country (cache 1 h — revue Fred 2026.12) ------------------------
// - Source temporelle unique : wanInfo.fetchedAt (wanFetchedAt supprimée).
// - Temporisation progressive en cas d'échec : 30 s → 1 min → 2 min → 10 min
//   max, remise à zéro au succès. Sans ça, une coupure Internet représentait
//   ~1 800 tentatives par heure.
// - En cas d'échec, la dernière valeur connue est conservée (jamais null si
//   on en a une).
// - Une seule requête simultanée : wanInFlight (dédup).
// - Changement de réseau → invalidation anticipée (voir meta() et
//   checkNetChange()).
const WAN_CACHE_MS = 3600000;    // 1 h
const WAN_BACKOFF_BASE = 30000;  // 30 s
const WAN_BACKOFF_MAX = 600000;  // 10 min
const WAN_NULL = { ip: null, country: null, city: null, isp: null };
let wanGeneration = 0;     // incrémentée à chaque désactivation : les réponses
                           // des requêtes encore en cours sont alors ignorées

// Purge complète à la désactivation (revue Fred 2026.12) : caches vidés et
// génération incrémentée — une réponse WAN en cours d'arrivée ne repeuple
// plus rien (ni cache ni snapshot), et le WAN repart vide.
function resetWan() {
  wanInfo = null;
  lastWan = null;
  wanFails = 0;
  wanNextTryAt = 0;
  wanGeneration++;
  // Interruption immédiate de la requête WAN en cours (revue Fred 2026.12) :
  // sans abort, la requête ipify se termine quand même (fuite de
  // confidentialité + bande passante) même si sa réponse est ensuite ignorée.
  if (wanCtrl) {
    try { wanCtrl.abort(); } catch { /* déjà terminé */ }
    wanCtrl = null;
  }
}

async function wan() {
  if (!wanEnabled) return { ...WAN_NULL };
  if (wanInfo && Date.now() - wanInfo.fetchedAt < WAN_CACHE_MS) return wanInfo;
  if (Date.now() < wanNextTryAt) return wanInfo || { ...WAN_NULL }; // temporisation en cours
  if (wanInFlight) return wanInFlight; // une requête à la fois
  const gen = wanGeneration; // désactivation pendant la requête → réponse ignorée
  wanInFlight = (async () => {
    callCount.wan++; // résolution effective (cache et temporisation déjà testés au-dessus)
    const stale = () => gen !== wanGeneration || !wanEnabled;
    let ctrl = null;
    let t = null;
    try {
      ctrl = new AbortController();
      wanCtrl = ctrl; // référence pour interrompre la requête en cours à la désactivation
      t = setTimeout(() => ctrl.abort(), 4000);
      const ipRes = await fetch('https://api.ipify.org?format=json', { signal: ctrl.signal });
      const { ip } = await ipRes.json();
      // Désactivation survenue après la récupération de l'IP : ne pas lancer la
      // requête de géolocalisation (revue Fred 2026.12 — aucune requête sortante
      // de plus après coupure WAN). Le contrôle final est conservé en filet.
      if (stale()) return { ...WAN_NULL };
      let country = null, city = null, isp = null;
      if (wanInfo && wanInfo.ip === ip) {
        // IP publique inchangée : géographie réutilisée — pas de 2e appel
        // ip-api (« au changement d'IP publique ou expiration »).
        ({ country, city, isp } = wanInfo);
      } else {
        try {
          const geoRes = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,countryCode,city,isp`, { signal: ctrl.signal });
          const geo = await geoRes.json();
          if (geo.status === 'success') {
            country = geo.country;
            city = geo.city;
            isp = geo.isp;
          }
        } catch { /* geo is best-effort */ }
      }
      if (stale()) return { ...WAN_NULL }; // réponse tardive ignorée (revue Fred 2026.12)
      wanInfo = { ip, country, city, isp, fetchedAt: Date.now() };
      wanFails = 0;
      wanNextTryAt = 0;
      return wanInfo;
    } catch {
      // Temporisation progressive : 30 s → 1 min → 2 min → 4 min → 8 min → 10 min max.
      // Pas de backoff si la requête a été purgée par une désactivation.
      if (!stale()) {
        wanFails++;
        wanNextTryAt = Date.now() + Math.min(WAN_BACKOFF_BASE * 2 ** (wanFails - 1), WAN_BACKOFF_MAX);
      }
      return wanInfo || { ...WAN_NULL }; // conservation de la dernière valeur connue
    } finally {
      if (t) clearTimeout(t); // nettoyage du timer sur tous les chemins (succès, échec, abort)
      if (wanCtrl === ctrl) wanCtrl = null;
      wanInFlight = null;
    }
  })();
  return wanInFlight;
}

// Jointure stats↔interfaces : sur Windows, si.networkStats() et
// si.networkInterfaces() ne partagent pas le même nom d'interface
// ("Ethernet" vs "Realtek PCIe GbE Family Controller"). On essaie plusieurs
// correspondances : nom exact, ifaceName (description), nom sans espaces/casse.
function matchStats(stats, iface, ifaceName) {
  if (!Array.isArray(stats) || !stats.length) return null;
  const norm = s => String(s || '').toLowerCase().replace(/[\s()#]+/g, '');
  const target = norm(iface);
  const targetName = norm(ifaceName);
  return stats.find(x => x.iface === iface)
    || (ifaceName ? stats.find(x => x.iface === ifaceName) : null)
    || stats.find(x => norm(x.iface) === target)
    || (ifaceName ? stats.find(x => norm(x.iface) === targetName) : null)
    || null;
}

// Débit calculé depuis les compteurs d'octets (fiables) : si.rx_sec peut
// rester à 0 sur certains Windows (compteurs de perf cassés) alors que
// rx_bytes bouge. Repli sur rx_sec si les octets ne bougent pas.
function computeRates(prev, s, now) {
  let rxMBs = 0, txMBs = 0;
  const dt = prev ? (now - prev.at) / 1000 : 0;
  if (prev && dt > 0.5) {
    const drx = s.rx_bytes != null && prev.rx != null ? (s.rx_bytes - prev.rx) / 1048576 : 0;
    const dtx = s.tx_bytes != null && prev.tx != null ? (s.tx_bytes - prev.tx) / 1048576 : 0;
    if (drx > 0) rxMBs = Math.round(drx / dt * 10) / 10;
    if (dtx > 0) txMBs = Math.round(dtx / dt * 10) / 10;
  }
  if (rxMBs === 0 && (s.rx_sec || 0) > 0) rxMBs = Math.round(s.rx_sec / 1048576 * 10) / 10;
  if (txMBs === 0 && (s.tx_sec || 0) > 0) txMBs = Math.round(s.tx_sec / 1048576 * 10) / 10;
  return { rxMBs, txMBs };
}

function parseAdapterStats(stdout) {
  const data = JSON.parse(String(stdout).trim());
  const list = Array.isArray(data) ? data : [data];
  return list.filter(a => a && a.Name).map(a => ({ iface: String(a.Name), rx_bytes: a.ReceivedBytes || 0, tx_bytes: a.SentBytes || 0 }));
}

// Repli Windows : si si.networkStats() renvoie des compteurs à 0 (perfmon
// cassé — connu après certaines mises à jour Windows), on lit les compteurs
// d'octets via Get-NetAdapterStatistics (PowerShell natif, sans admin).
async function windowsAdapterStats() {
  try {
    const { exec } = require('child_process');
    const { promisify } = require('util');
    const execP = promisify(exec);
    const { stdout } = await execP('powershell.exe -NoProfile -NonInteractive -Command "Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json -Compress"', { timeout: 8000, windowsHide: true });
    return parseAdapterStats(stdout);
  } catch {
    return null;
  }
}

// Repli ultime (Windows) : netstat -e — fonctionne toujours, indépendant de
// perfmon. La 1re ligne à deux nombres est la ligne "Octets/Bytes" (toujours
// la première dans netstat -e, label localisé mais position stable).
function parseNetstatTotals(stdout) {
  for (const line of String(stdout).split('\n')) {
    const m = line.match(/^\s*\S+\s+(\d+)\s+(\d+)\s*$/);
    if (m) return { rx_bytes: parseInt(m[1], 10), tx_bytes: parseInt(m[2], 10) };
  }
  return null;
}

async function netstatTotals() {
  callCount.netstat++; // repli subprocess : netstat -e
  try {
    const { exec } = require('child_process');
    const { promisify } = require('util');
    const execP = promisify(exec);
    const { stdout } = await execP('netstat -e', { timeout: 5000, windowsHide: true });
    return parseNetstatTotals(stdout);
  } catch {
    return null;
  }
}

// Interfaces système/pseudo (jamais de trafic utilisateur réel) :
// awdl0/llw0 (Apple Wireless Direct Link), utun* (VPN/tunnels), gif/stf,
// tap/tun, isatap/teredo… + toute interface sans IP ROUTABLE (une ip6
// link-local fe80:: seule ne sert à rien).
const BAD_IFACE_RE = /^(awdl|llw|utun|gif|stf|tap|tun|isatap|teredo|p2p|ap)\d*/i;
function isUsefulIface(i) {
  if (i.internal || i.virtual) return false;
  if (BAD_IFACE_RE.test(i.iface || '')) return false;
  if (i.ip4) return true;
  return !!i.ip6 && !String(i.ip6).startsWith('fe80:');
}

// --- macOS : netstat -ib direct (systeminformation est cassé sur macOS 26 :
// si.networkStats() ne renvoie qu'une seule interface utun au lieu de toutes).
// Format stable : lignes "<Link#N>" avec compteurs; adresse MAC absente pour
// les tunnels → compter depuis la fin : Ibytes = len-5, Obytes = len-2.
function parseNetstatIB(stdout) {
  const out = [];
  for (const line of String(stdout).split('\n')) {
    if (!line.includes('<Link#')) continue;
    const p = line.trim().split(/\s+/);
    if (p.length < 9) continue;
    out.push({
      iface: p[0],
      rx_bytes: parseInt(p[p.length - 5], 10) || 0,
      tx_bytes: parseInt(p[p.length - 2], 10) || 0
    });
  }
  return out;
}

async function netstatIB() {
  callCount.netstat++; // repli subprocess : netstat -ib (macOS 26)
  try {
    const { exec } = require('child_process');
    const { promisify } = require('util');
    const execP = promisify(exec);
    const { stdout } = await execP('netstat -ib', { timeout: 5000 });
    return parseNetstatIB(stdout);
  } catch {
    return null;
  }
}

// --- Sélection de source : lecture, mémorisation, réévaluation (revue Fred
// 2026.12). readSource(name) → données, ou null si la source ne fonctionne
// pas à cet instant (dégradation propre, jamais d'exception).
async function readSource(name) {
  if (name === 'si') {
    const r = await deps.stats().catch(() => null);
    if (!Array.isArray(r) || !r.length) return null;
    // Windows : perfmon cassé → compteurs d'octets à 0 (heuristique existante).
    if (process.platform === 'win32' && r.every(s => !s.rx_bytes)) return null;
    return r;
  }
  if (name === 'netadapter') {
    const r = await deps.adapterStats().catch(() => null);
    return r && r.length ? r : null;
  }
  if (name === 'netstat-ib') {
    const r = await deps.netstatIB().catch(() => null);
    return r && r.length ? r : null;
  }
  if (name === 'netstat-e') {
    const r = await deps.netstatE().catch(() => null);
    return r ? r : null;
  }
  return null;
}

// Changement de source → réinitialisation des compteurs de référence (revue
// Fred 2026.12) : des compteurs différents ne sont pas comparables entre eux,
// sans reset le premier débit après changement serait un pic artificiel. Le
// latch txBrokenWin est aussi réinitialisé : état propre à la source précédente.
function resetStatsCounters() {
  prevBytes.clear();
  prevNetstat = null;
  txBrokenWin = false;
}

// Retourne { list, aggregate } : list = stats par interface (ou []) ;
// aggregate = totaux netstat -e (repli ultime Windows, pas de nommage par
// interface — les débits sont affectés à l'interface par défaut dans collect()).
async function readStats() {
  const chain = statsChain();
  const now0 = Date.now();
  // Source mémorisée encore valide → on l'utilise directement, sans re-sonder
  // la source principale : c'est tout l'intérêt de la mémorisation (pas de
  // re-parcours PowerShell/systeminformation à chaque tick).
  const fresh = !!statsSourceName && (now0 - statsSourceAt) < statsMemoryMs;
  const order = fresh
    ? [statsSourceName].concat(chain.filter(n => n !== statsSourceName))
    : chain;
  for (const name of order) {
    const r = await readSource(name);
    if (r === null) continue;
    if (statsSourceName !== name) {
      if (statsSourceName) resetStatsCounters(); // changement de source → pas de pic
      statsSourceName = name;
      statsSourceAt = Date.now(); // la (re-)mémorisation démarre la fenêtre de validité
      try { require('../logger').debug('network', 'source de stats :', name); } catch { /* logger pas dispo (test) */ }
    } else if (!fresh) {
      // Parcours après expiration, même source reconfirmée → fenêtre relancée
      // (sinon on re-sonderait la chaîne complète à chaque tick).
      statsSourceAt = Date.now();
    }
    return name === 'netstat-e' ? { list: [], aggregate: r } : { list: r, aggregate: null };
  }
  return { list: [], aggregate: null };
}

// Métadonnées réseau (interfaces + passerelle) — cadence medium. Entre deux
// rafraîchissements, le snapshot réutilise les dernières données connues.
async function meta() {
  if (metaCache && Date.now() - metaCache.at < tierMs.medium) return metaCache;
  const [ifaces, defGw] = await Promise.all([
    deps.ifaces().catch(() => null),
    deps.gateway().catch(() => null)
  ]);
  // Échec complet : on garde les anciennes métadonnées et on retentera au tick
  // suivant (un décrochage réseau ne doit pas faire disparaître la liste).
  if (ifaces === null && defGw === null) {
    return metaCache || { ifaces: [], defGw: null, at: 0 };
  }
  const prev = metaCache;
  metaCache = {
    ifaces: ifaces !== null ? ifaces : (metaCache ? metaCache.ifaces : []),
    defGw: defGw !== null ? defGw : (metaCache ? metaCache.defGw : null),
    at: Date.now()
  };
  // Changement de réseau détecté (revue Fred 2026.12) : interfaces ou
  // passerelle différentes → l'IP publique a probablement changé aussi →
  // invalidation anticipée du cache WAN. La dernière valeur connue continue
  // de s'afficher (via lastWan) jusqu'à l'arrivée de la nouvelle.
  if (prev && (JSON.stringify(prev.ifaces) !== JSON.stringify(metaCache.ifaces)
    || JSON.stringify(prev.defGw) !== JSON.stringify(metaCache.defGw))) {
    wanInfo = null;
    wanFails = 0;
    wanNextTryAt = 0;
  }
  return metaCache;
}

// Invalidation anticipée du cache interfaces (revue Fred 2026.12 — point B) :
// les stats sont déjà lues à chaque tick rapide, elles servent de signal
// gratuit — une interface avec trafic inconnue du cache (VPN, Docker,
// adaptateur USB, virtualisation…) force une relecture au tick suivant au
// lieu d'attendre le tier medium. Garde anti-boucle : on n'invalide que si le
// signal a changé depuis la dernière invalidation (pas de relecture en boucle
// si l'interface reste inconnue du cache — ex. bizarrerie de nommage).
function checkNetChange(stats) {
  if (!metaCache || !Array.isArray(stats) || !stats.length) return;
  const norm = s => String(s || '').toLowerCase().replace(/[\s()#]+/g, '');
  const known = new Set();
  for (const i of metaCache.ifaces || []) {
    known.add(norm(i.iface));
    if (i.ifaceName) known.add(norm(i.ifaceName));
  }
  const unknown = stats
    .filter(s => s.iface && ((s.rx_bytes || 0) + (s.tx_bytes || 0)) > 0 && !known.has(norm(s.iface)))
    .map(s => norm(s.iface)).sort().join('|');
  if (!unknown) { lastUnknownSig = ''; return; }
  if (unknown !== lastUnknownSig) {
    lastUnknownSig = unknown;
    metaCache = null; // relecture au tick suivant (tier fast)
  }
}

// Table de routage — cadence slow (60 s en profil normal). En cas d'échec,
// le cache précédent est conservé ; sans cache, liste vide (comme avant).
async function routesCached() {
  if (routesCache && Date.now() - routesCache.at < tierMs.slow) return routesCache.routes;
  const r = await deps.routes();
  if (r !== null && r !== undefined) {
    routesCache = { routes: r, at: Date.now() };
  }
  return routesCache ? routesCache.routes : [];
}

async function collect() {
  try {
    // Lecture des stats via la sélection de source mémorisée (revue Fred
    // 2026.12) — readStats ne lève jamais, dégradation propre garantie.
    const [statsRes, metaData, routesData] = await Promise.all([
      readStats().catch(() => ({ list: [], aggregate: null })),
      meta(),
      routesCached()
    ]);
    const stats0 = statsRes.list;
    const ntAgg = statsRes.aggregate; // totaux netstat -e (repli ultime Windows)
    // WAN hors chemin critique (revue Fred 2026.12) : le snapshot n'attend
    // jamais Internet — il embarque la dernière valeur connue et déclenche un
    // rafraîchissement en arrière-plan. Désactivé : aucune requête, snapshot
    // vide, et les réponses encore en cours sont ignorées (génération WAN).
    const wanGen = wanGeneration;
    if (wanEnabled) deps.wan().then(w => {
      if (wanGen === wanGeneration && wanEnabled && w && w.ip) lastWan = w;
    }).catch(() => {});
    const wanData = wanEnabled ? (lastWan || WAN_NULL) : WAN_NULL;
    checkNetChange(stats0 || []);
    // Les sources par plateforme sont choisies dans readStats() (chaîne +
    // mémorisation + réévaluation de la source principale — revue Fred
    // 2026.12) ; collect() ne fait que consommer le résultat.
    const stats = stats0 || [];
    let anyMatched = false;
    const now = Date.now();
    const ifaceList = (metaData.ifaces || [])
      .filter(isUsefulIface)
      .map(i => {
        const s = matchStats(stats, i.iface, i.ifaceName);
        if (s) anyMatched = true;
        let rxMBs = 0, txMBs = 0;
        if (s) {
          const key = i.iface + '|' + (i.ifaceName || '');
          const rates = computeRates(prevBytes.get(key), s, now);
          rxMBs = rates.rxMBs; txMBs = rates.txMBs;
          prevBytes.set(key, { rx: s.rx_bytes, tx: s.tx_bytes, at: now });
          // Latch : compteur d'envoi cassé (octets reçus qui bougent, envoyés à 0)
          if (s.rx_bytes > 0 && s.tx_bytes === 0) txBrokenWin = true;
        }
        return {
          iface: i.iface,
          ifaceName: i.ifaceName || null,
          type: i.type === 'wifi' ? 'Wi-Fi' : i.type === 'ethernet' ? 'Ethernet' : i.type,
          ip4: i.ip4, ip6: i.ip6, mac: i.mac,
          speed: i.speed ? `${i.speed} Mb/s` : null,
          operstate: i.operstate,
          rxMBs,
          txMBs,
          rxTotalGB: s ? Math.round(s.rx_bytes / 1073741824 * 100) / 100 : 0,
          txTotalGB: s ? Math.round(s.tx_bytes / 1073741824 * 100) / 100 : 0,
          isDefault: metaData.defGw && metaData.defGw.iface === i.iface
        };
      });
    // Les tunnels (utun/tap/tun) ne s'affichent que s'ils transportent du
    // trafic réel (VPN actif) — sinon on ne montre que les vraies interfaces.
    const visible = ifaceList.filter(i => !/^(utun|tap|tun)\d*$/i.test(i.iface) || i.rxMBs > 0 || i.txMBs > 0);
    // Repli tx Windows : compteur SentBytes cassé (latch txBrokenWin) — le
    // débit sortant vient de netstat -e (agrégé, affecté à l'interface par
    // défaut qui porte l'essentiel du trafic). Toutes les 2 s tant que cassé.
    if (process.platform === 'win32' && txBrokenWin && !ntAgg && now - lastNetstatAt > 2000) {
      lastNetstatAt = now;
      const nt = await deps.netstatE().catch(() => null); // via deps : injectable (tests)
      if (nt) {
        const dt = prevNetstat ? (now - prevNetstat.at) / 1000 : 0;
        if (prevNetstat && dt > 0.5) {
          const dtx = (nt.tx_bytes - prevNetstat.tx) / 1048576;
          if (dtx > 0) {
            const target = visible.find(i => i.isDefault) || visible[0];
            target.txMBs = Math.round(dtx / dt * 10) / 10;
            try {
              const logger = require('../logger');
              logger.debug('network', 'netstat -e fallback for TX:', target.iface, target.txMBs, 'MB/s');
            } catch { /* logger pas dispo (test) */ }
          }
        }
        prevNetstat = { rx: nt.rx_bytes, tx: nt.tx_bytes, at: now };
      }
    }
    // Repli ultime Windows : netstat -e (totaux système, pas de nommage par
    // interface) → débits affectés à l'interface par défaut. Les compteurs de
    // référence ont été réinitialisés au changement de source (revue Fred
    // 2026.12) : aucun pic artificiel.
    if (ntAgg) {
      const dt = prevNetstat ? (now - prevNetstat.at) / 1000 : 0;
      if (prevNetstat && dt > 0.5) {
        const drx = Math.max(0, (ntAgg.rx_bytes - prevNetstat.rx) / 1048576);
        const dtx = Math.max(0, (ntAgg.tx_bytes - prevNetstat.tx) / 1048576);
        const target = visible.find(i => i.isDefault) || visible[0];
        if (target) {
          target.rxMBs = Math.round(drx / dt * 10) / 10;
          target.txMBs = Math.round(dtx / dt * 10) / 10;
        }
      }
      prevNetstat = { rx: ntAgg.rx_bytes, tx: ntAgg.tx_bytes, at: now };
    }
    // Diagnostic (seulement si AUCUNE interface n'a pu être jointe, 1×/min) :
    // un réseau au repos (0 MB/s) n'est PAS une erreur de jointure.
    if ((stats || []).length && ifaceList.length && !anyMatched) {
      if (now - lastJoinWarnAt > 60000) {
        lastJoinWarnAt = now;
        try {
          const logger = require('../logger');
          logger.warn('network', 'stats/iface join failed — stats names:', (stats || []).map(s => s.iface).join(' | '), '— iface names:', ifaceList.map(i => i.iface + (i.ifaceName ? ' (' + i.ifaceName + ')' : '')).join(' | '));
        } catch { /* logger pas dispo (test) */ }
      }
    }
    // Log brut (debug, 1×/min) : valeurs réelles de si.networkStats() — permet
    // de voir si les compteurs bougent pendant un speedtest.
    if (now - lastRawLogAt > 60000) {
      lastRawLogAt = now;
      try {
        const logger = require('../logger');
        logger.debug('network', 'raw stats:', JSON.stringify((stats || []).map(s => ({ iface: s.iface, rx_sec: s.rx_sec, tx_sec: s.tx_sec, rx_bytes: s.rx_bytes, tx_bytes: s.tx_bytes }))).slice(0, 900));
      } catch { /* logger pas dispo (test) */ }
    }
    return {
      ok: true,
      interfaces: visible,
      defaultGateway: metaData.defGw ? { iface: metaData.defGw.iface, ip4: metaData.defGw.ip4 } : null,
      wan: wanData,
      routes: routesData
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { collect, configure, matchStats, computeRates, parseAdapterStats,
  parseNetstatTotals, parseNetstatIB, isUsefulIface, getCallCount, name: 'network',
  // exports de test :
  getTiers: () => ({ ...tierMs }), _setDeps,
  _wan: wan,
  _wanState: () => ({ fails: wanFails, nextTryIn: wanNextTryAt - Date.now(), enabled: wanEnabled }),
  _readStats: readStats,
  _statsChain: statsChain,
  _statsSourceState: () => ({ name: statsSourceName, ageMs: Date.now() - statsSourceAt }),
  _setStatsMemoryMs: (ms) => { if (Number.isFinite(ms) && ms > 0) statsMemoryMs = ms; } };
