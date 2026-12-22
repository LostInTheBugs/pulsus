'use strict';
// Cadences internes du collecteur network (audit perf 2026.12, lot E).
// Tests purs : sources externes injectées via _setDeps — aucun appel système,
// aucun appel réseau (wan stubbé), pas d'Electron.
// Couvre aussi la revue Fred 2026.12 (points A/B) : WAN hors chemin critique,
// source temporelle unique wanInfo.fetchedAt, temporisation progressive,
// dédup, invalidation anticipée au changement de réseau, désactivation WAN,
// et cache interfaces expirant au tier medium avec relecture anticipée.
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require des modules main.
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-net-cadence-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

const network = isolatedNetwork();

// Isoler aussi les sources de secours propres à Windows et macOS.
// Les scénarios peuvent ensuite remplacer chaque dépendance individuellement.
function isolatedNetwork() {
  const net = require('../src/main/collectors/network');
  net._setDeps({
    stats: async () => [],
    ifaces: async () => [OK_IFACE],
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES,
    adapterStats: async () => [],
    netstatIB: async () => [],
    netstatE: async () => null
  });
  return net;
}

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const OK_IFACE = { iface: 'eth0', ifaceName: 'Realtek', type: 'ethernet', ip4: '10.0.0.8', ip6: null, mac: 'aa:bb', speed: 1000, operstate: 'up' };
const OK_GW = { iface: 'eth0', ip4: '10.0.0.1' };
const OK_ROUTES = [{ dest: 'default', gateway: '10.0.0.1', isDefault: true }];

(async () => {
  // ── 0. configure — intervalles du profil ─────────────────────────────────
  const d0 = network.getTiers();
  t('tiers par défaut ≈ profil normal (2/10/60 s)',
    d0.fast === 2000 && d0.medium === 10000 && d0.slow === 60000);
  network.configure({ fast: 1000, medium: 1000, slow: 2000 });
  const d1 = network.getTiers();
  t('configure : tiers acceptés (1/1/2 s pour le test)',
    d1.fast === 1000 && d1.medium === 1000 && d1.slow === 2000);
  network.configure({ medium: -1, slow: 'x', fast: null });
  t('configure : valeurs invalides ignorées',
    network.getTiers().medium === 1000 && network.getTiers().slow === 2000 && network.getTiers().fast === 1000);

  // ── Compteurs par source (tout est stubbé, aucun appel réel) ─────────────
  const calls = { stats: 0, ifaces: 0, gateway: 0, routes: 0, wan: 0 };
  network._setDeps({
    stats: async () => { calls.stats++; return [{ iface: 'eth0', rx_bytes: 1048576, tx_bytes: 524288 }]; },
    ifaces: async () => { calls.ifaces++; return [OK_IFACE]; },
    gateway: async () => { calls.gateway++; return OK_GW; },
    routes: async () => { calls.routes++; return OK_ROUTES; },
    wan: async () => { calls.wan++; return { ip: '1.2.3.4', country: 'FR', city: 'Paris', isp: 'X' }; }
  });

  // ── 1. Tick 1 : tout est rafraîchî une fois ───────────────────────────────
  let snap = await network.collect();
  t('tick 1 : ok + forme du snapshot inchangée',
    snap.ok === true && Array.isArray(snap.interfaces) && Array.isArray(snap.routes)
    && 'wan' in snap && 'defaultGateway' in snap);
  t('tick 1 : stats/interfaces/passerelle/routes appelées une fois',
    calls.stats === 1 && calls.ifaces === 1 && calls.gateway === 1 && calls.routes === 1);
  t('tick 1 : jointure stats↔interfaces + débit présent',
    snap.interfaces.length === 1 && snap.interfaces[0].iface === 'eth0'
    && typeof snap.interfaces[0].rxMBs === 'number' && typeof snap.interfaces[0].txMBs === 'number'
    && snap.interfaces[0].isDefault === true);
  t('tick 1 : passerelle et routes du snapshot',
    snap.defaultGateway && snap.defaultGateway.iface === 'eth0'
    && snap.routes.length === 1 && snap.routes[0].dest === 'default');
  t('tick 1 : WAN hors chemin critique — snapshot sans attente réseau',
    snap.wan && snap.wan.ip === null); // 1er tick : aucune valeur connue encore

  // ── 2. Tick 2 (+300 ms) : seules les stats (fast) tournent ────────────────
  await sleep(300);
  snap = await network.collect();
  t('tick 2 (+300 ms) : stats re-appelées, métadonnées réutilisées',
    calls.stats === 2 && calls.ifaces === 1 && calls.gateway === 1 && calls.routes === 1);
  t('tick 2 : valeur WAN du rafraîchissement en arrière-plan',
    snap.wan && snap.wan.ip === '1.2.3.4'); // stub résolu entre-temps → embarquée

  // ── 3. Tick 3 (+1,3 s) : medium (1 s) échu, slow (2 s) pas encore ─────────
  await sleep(1000);
  snap = await network.collect();
  t('tick 3 (+1,3 s) : interfaces+passerelle rafraîchies, routes toujours en cache',
    calls.stats === 3 && calls.ifaces === 2 && calls.gateway === 2 && calls.routes === 1);

  // ── 4. Tick 4 (+2,5 s) : slow (2 s) échu → routes relues ──────────────────
  await sleep(1200);
  snap = await network.collect();
  t('tick 4 (+2,5 s) : routes rafraîchies (slow échu), medium aussi échu',
    calls.stats === 4 && calls.routes === 2 && calls.ifaces === 3 && calls.gateway === 3);

  // ── 5. Panne : les dernières métadonnées connues sont conservées ──────────
  network._setDeps({
    ifaces: async () => { calls.ifaces++; throw new Error('panne si'); },
    gateway: async () => { calls.gateway++; throw new Error('panne si'); },
    routes: async () => { calls.routes++; return null; } // routes() renvoie null en erreur
  });
  await sleep(2100); // medium et slow échos → tentatives en échec
  snap = await network.collect();
  t('panne si : interfaces/passerelle conservées (pas de liste vidée)',
    snap.interfaces.length === 1 && snap.interfaces[0].iface === 'eth0'
    && snap.defaultGateway && snap.defaultGateway.iface === 'eth0');
  t('panne routes : cache précédent conservé',
    snap.routes.length === 1 && snap.routes[0].dest === 'default');
  t('panne : les stats (fast) continuent de tourner', calls.stats === 5);
  t('panne : tentatives réitérées aux ticks suivants (pas de cache figé)',
    calls.ifaces >= 4 && calls.routes >= 3);

  // ── 6. Compteurs d'appels réels : à zéro quand les deps sont injectées ────
  const cc = network.getCallCount();
  t('getCallCount : clés présentes',
    ['stats', 'ifaces', 'gateway', 'routes', 'wan', 'netstat'].every(k => k in cc));
  t('getCallCount : à zéro avec deps injectées (aucun appel système réel)',
    Object.values(cc).every(v => v === 0));

  // ── 7. Cache WAN 1 h : un seul fetch réel tant que l'IP ne change pas ─────
  // Instance fraîche (state vierge) + fetch stubbé : prouve que la source
  // temporelle unique wanInfo.fetchedAt est bien posée (le bug wanFetchedAt
  // jamais assigné faisait fetcher à chaque tick) et que le rafraîchissement
  // en arrière-plan ne re-fetch pas tant que le cache d'une heure est valide.
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const fresh = isolatedNetwork();
  let fetches = 0;
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    fetches++;
    return { json: async () => String(url).includes('ip-api')
      ? { status: 'success', country: 'FR', city: 'Paris', isp: 'Test' }
      : { ip: '203.0.113.7' } };
  };
  await fresh.collect();
  await sleep(150); // le rafraîchissement en arrière-plan se termine (ipify + ip-api)
  const fetchesAfter1 = fetches;
  await fresh.collect();
  await sleep(150);
  t('cache WAN 1 h : pas de 2e fetch si l\'IP est en cache',
    fetchesAfter1 === 2 && fetches === fetchesAfter1);
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 8. WAN hors chemin critique + dédup (revue Fred 2026.12, point A) ─────
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f8 = isolatedNetwork();
  f8._setDeps({
    stats: async () => [],
    ifaces: async () => [OK_IFACE],
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES
  });
  let slowFetches = 0;
  global.fetch = async () => { slowFetches++; await sleep(300); return { json: async () => ({ ip: '203.0.113.8' }) }; };
  const t8 = Date.now();
  await f8.collect();
  t('WAN hors chemin critique : collect() n\'attend pas un réseau lent', Date.now() - t8 < 250);
  const [w1, w2, w3] = await Promise.all([f8._wan(), f8._wan(), f8._wan()]);
  t('WAN : appels simultanés → une seule chaîne de fetch (dédup)',
    slowFetches === 2 && w1 === w2 && w2 === w3 && w1.ip === '203.0.113.8');
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 9. Changement de réseau → cache WAN invalidé avant 1 h ────────────────
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f9 = isolatedNetwork();
  let ifaces9 = [OK_IFACE];
  let fetch9 = 0;
  f9._setDeps({
    stats: async () => [],
    ifaces: async () => ifaces9,
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES
  });
  global.fetch = async (url) => {
    fetch9++;
    return { json: async () => String(url).includes('ip-api')
      ? { status: 'success', country: 'FR', city: 'Paris', isp: 'Test' }
      : { ip: '203.0.113.20' } };
  };
  f9.configure({ medium: 1000 }); // tier medium rapide pour le test
  await f9.collect();
  await sleep(150);
  t('WAN : résolution initiale (ipify + ip-api)', fetch9 === 2);
  // Changement réseau : nouvelle interface VPN (tun0)
  ifaces9 = [OK_IFACE, { iface: 'tun0', ifaceName: 'tun0', type: 'ethernet', ip4: '10.0.0.9', ip6: null, mac: 'cc:dd', speed: 1000, operstate: 'up' }];
  await sleep(1100); // medium (1 s) écoulé
  await f9.collect(); // meta() relit → changement détecté → wanInfo invalidée
  await sleep(150);
  t('changement de réseau : cache WAN invalidé (< 1 h) → re-fetch', fetch9 === 4);
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 10. Échec WAN → temporisation progressive ─────────────────────────────
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f10 = isolatedNetwork();
  let downFetches = 0;
  global.fetch = async () => { downFetches++; throw new Error('net down'); };
  const rFail = await f10._wan();
  t('WAN échec : forme null (aucune valeur en cache)', rFail.ip === null && rFail.country === null);
  const st10 = f10._wanState();
  t('WAN backoff : échec compté, fenêtre ~30 s', st10.fails === 1 && st10.nextTryIn > 25000 && st10.nextTryIn <= 30000);
  await f10._wan(); // temporisation en cours → pas de nouvel appel
  t('WAN backoff : pas de nouvel essai avant la fin de la fenêtre', downFetches === 1);
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 11. Désactivation de la détection WAN (paramètres) ────────────────────
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f11 = isolatedNetwork();
  f11.configure({ wanEnabled: false });
  let wan11 = 0;
  global.fetch = async () => { wan11++; return { json: async () => ({ ip: '1.2.3.4' }) }; };
  f11._setDeps({
    stats: async () => [],
    ifaces: async () => [OK_IFACE],
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES
  });
  const s11 = await f11.collect();
  await sleep(100);
  t('wanEnabled=false : aucune requête sortante, snapshot null', wan11 === 0 && s11.wan.ip === null);
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 12. Invalidation anticipée : interface avec trafic inconnue du cache ──
  // (VPN, Docker, adaptateur USB… — le cache medium ne doit pas figer la vue)
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f12 = isolatedNetwork();
  f12.configure({ medium: 60000 }); // medium long : seul checkNetChange force une relecture
  let ifaces12 = 0;
  let stats12 = async () => [{ iface: 'eth0', rx_bytes: 1000, tx_bytes: 0 }];
  f12._setDeps({
    stats: async () => stats12(),
    ifaces: async () => { ifaces12++; return [OK_IFACE]; },
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES,
    wan: async () => ({ ip: null }) // pas de WAN réel ici
  });
  await f12.collect(); // meta mise en cache
  await f12.collect(); // medium non écoulé → pas de relecture
  t('checkNetChange : pas d\'invalidation intempestive (réseau stable)', ifaces12 === 1);
  stats12 = async () => [ // nouvelle interface avec trafic (VPN) inconnue du cache
    { iface: 'eth0', rx_bytes: 1000, tx_bytes: 0 },
    { iface: 'wg0', rx_bytes: 5000, tx_bytes: 100 }
  ];
  await f12.collect(); // checkNetChange détecte wg0 → metaCache invalidée
  await f12.collect(); // meta() relit (cache null)
  t('checkNetChange : interface avec trafic → relecture anticipée', ifaces12 === 2);
  await f12.collect(); // signature inchangée → pas de boucle
  t('checkNetChange : pas de relecture en boucle (signature inchangée)', ifaces12 === 2);
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 13. Transition WAN complète (revue Fred 2026.12) ─────────────────────
  // WAN activé → IP publique récupérée → WAN désactivé → snapshot vide →
  // réponse tardive éventuelle ignorée → WAN réactivé → nouvelle récupération.
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f13 = isolatedNetwork();
  const baseDeps13 = {
    stats: async () => [],
    ifaces: async () => [OK_IFACE],
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES
  };
  // 13a. Activé : l'IP publique est récupérée puis embarquée au tick suivant.
  let wanCalls13 = 0;
  f13._setDeps({
    ...baseDeps13,
    wan: async () => { wanCalls13++; return { ip: '192.0.2.1', country: 'FR', city: null, isp: null }; }
  });
  await f13.collect(); // déclenche le rafraîchissement WAN en arrière-plan
  await sleep(50);
  const s13a = await f13.collect();
  t('WAN activé : IP publique récupérée puis embarquée au tick suivant',
    wanCalls13 >= 1 && s13a.wan.ip === '192.0.2.1');
  // 13b. Désactivé : snapshot vide immédiatement, aucune requête sortante.
  f13.configure({ wanEnabled: false });
  const s13b = await f13.collect();
  t('WAN désactivé : snapshot vide (ancienne IP purgée)',
    s13b.wan.ip === null && s13b.wan.country === null && s13b.wan.isp === null);
  await sleep(50);
  const s13c = await f13.collect();
  t('WAN désactivé : snapshot toujours vide aux ticks suivants', s13c.wan.ip === null);
  // 13c. Réponse tardive : lancée avant désactivation, résolue après → ignorée.
  let resolveLate13;
  f13._setDeps({ ...baseDeps13, wan: () => new Promise(res => { resolveLate13 = res; }) });
  f13.configure({ wanEnabled: true }); // réactivé pour lancer la requête
  await f13.collect(); // déclenche la requête WAN (en attente)
  f13.configure({ wanEnabled: false }); // désactivation PENDANT la requête
  resolveLate13({ ip: '192.0.2.1', country: 'FR', city: null, isp: null }); // réponse tardive
  await sleep(50);
  const s13d = await f13.collect();
  t('WAN : réponse tardive ignorée après désactivation', s13d.wan.ip === null);
  // 13d. Réactivé : nouvelle récupération (pas l'ancienne IP).
  f13._setDeps({
    ...baseDeps13,
    wan: async () => ({ ip: '198.51.100.7', country: 'FR', city: null, isp: null })
  });
  f13.configure({ wanEnabled: true });
  await f13.collect();
  await sleep(50);
  const s13e = await f13.collect();
  t('WAN réactivé : nouvelle récupération (IP fraîche, pas l\'ancienne)',
    s13e.wan.ip === '198.51.100.7' && s13e.wan.ip !== '192.0.2.1');
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 13bis. Génération interne de wan() : réponse en vol ignorée ───────────
  // Même transition, mais au niveau de wan() avec fetch stubbé : une réponse
  // ipify résolue APRÈS la désactivation ne repeuple ni cache ni retour.
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f13b = isolatedNetwork();
  let resolveIp13;
  global.fetch = async (url) => {
    if (String(url).includes('ipify')) {
      return new Promise(res => { resolveIp13 = () => res({ json: async () => ({ ip: '192.0.2.1' }) }); });
    }
    return { json: async () => ({ status: 'fail' }) }; // géo best-effort
  };
  const pLate13 = f13b._wan(); // requête en cours
  f13b.configure({ wanEnabled: false }); // désactivation pendant la requête
  resolveIp13(); // la réponse tardive arrive
  const rLate13 = await pLate13;
  t('wan() : réponse tardive ignorée (retour null, cache non repeuplé)', rLate13.ip === null);
  f13b.configure({ wanEnabled: true }); // réactivation
  global.fetch = async (url) => String(url).includes('ipify')
    ? { json: async () => ({ ip: '198.51.100.7' }) }
    : { json: async () => ({ status: 'fail' }) };
  const rNew13 = await f13b._wan();
  t('wan() réactivé : nouvelle récupération (IP fraîche)', rNew13.ip === '198.51.100.7');
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 13ter. Pas de géolocalisation après désactivation (revue Fred 2026.12) ──
  // La réponse ipify arrive APRÈS la désactivation : le contrôle stale() placé
  // juste après la récupération de l'IP doit empêcher le lancement de la
  // requête ip-api (confidentialité — aucune requête sortante de plus).
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f13c = isolatedNetwork();
  let calls13c = [];
  let resolveIp13c;
  global.fetch = async (url) => {
    calls13c.push(String(url));
    if (String(url).includes('ipify')) {
      return new Promise(res => { resolveIp13c = () => res({ json: async () => ({ ip: '203.0.113.9' }) }); });
    }
    return { json: async () => ({ status: 'success', country: 'FR', city: 'Paris', isp: 'ISP' }) };
  };
  const p13c = f13c._wan(); // requête ipify en cours
  f13c.configure({ wanEnabled: false }); // désactivation avant la réponse ipify
  resolveIp13c(); // la réponse ipify arrive après la désactivation
  const r13c = await p13c;
  t('wan() : snapshot vide après désactivation pendant la requête', r13c.ip === null);
  t('wan() : aucune requête de géolocalisation après désactivation (stale après IP)',
    !calls13c.some(c => c.includes('ip-api')));
  f13c.configure({ wanEnabled: true }); // réactivation + nettoyage
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 13quater. Interruption de la requête en vol à la désactivation ────────
  // « Dans l'idéal » de Fred : conserver le AbortController actif permet
  // d'interrompre immédiatement la requête ipify en cours (au lieu de la
  // laisser se terminer puis ignorer sa réponse).
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f13d = isolatedNetwork();
  let calls13d = [];
  let ipifyAborted13d = false;
  global.fetch = async (url, opts) => {
    calls13d.push(String(url));
    if (String(url).includes('ipify')) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ json: async () => ({ ip: '203.0.113.10' }) }), 3000);
        const sig = opts && opts.signal;
        if (sig) {
          if (sig.aborted) { clearTimeout(timer); ipifyAborted13d = true; reject(new Error('aborted')); return; }
          sig.addEventListener('abort', () => { clearTimeout(timer); ipifyAborted13d = true; reject(new Error('aborted')); });
        }
      });
    }
    return { json: async () => ({ status: 'success', country: 'FR' }) };
  };
  const p13d = f13d._wan(); // ipify en vol (timer 3 s)
  await sleep(20); // laisse la requête démarrer
  f13d.configure({ wanEnabled: false }); // désactivation → doit interrompre
  const r13d = await p13d; // sans abort : attendu ~3 s ; avec abort : immédiat
  t('wan() en vol : requête ipify interrompue à la désactivation (abort)',
    ipifyAborted13d === true && r13d.ip === null);
  t('wan() en vol : aucune géolocalisation lancée après interruption',
    !calls13d.some(c => c.includes('ip-api')));
  f13d.configure({ wanEnabled: true });
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 14. Aucun accès Internet → backoff sans ralentissement local ─────────
  // (tableau Fred) : la résolution WAN échoue → collect() reste hors chemin
  // critique, l'échec compte, la fenêtre de backoff empêche tout re-fetch.
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f14 = isolatedNetwork();
  f14._setDeps({
    stats: async () => [],
    ifaces: async () => [OK_IFACE],
    gateway: async () => OK_GW,
    routes: async () => OK_ROUTES
  });
  let down14 = 0;
  global.fetch = async () => { down14++; throw new Error('ENOTFOUND'); };
  const t14 = Date.now();
  const r14 = await f14.collect();
  const el14 = Date.now() - t14;
  t('Aucun accès Internet : collect() reste rapide (WAN hors chemin critique)',
    el14 < 250 && r14.ok === true && r14.wan.ip === null);
  await sleep(100); // le fetch en arrière-plan échoue → backoff posé
  const st14 = f14._wanState();
  t('Aucun accès Internet : échec compté, fenêtre de backoff ~30 s',
    st14.fails === 1 && st14.nextTryIn > 25000 && st14.nextTryIn <= 30000);
  const t14b = Date.now();
  await f14.collect(); // backoff en cours → aucun nouvel essai sortant
  t('Aucun accès Internet : pas de re-fetch pendant la fenêtre, collect() rapide',
    down14 === 1 && Date.now() - t14b < 250);
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 15. Changement de profil → nouvelles cadences appliquées ─────────────
  // (tableau Fred) : profil « lent » (gros tiers) → rien n'est re-lu ; puis
  // passage en profil « temps réel » (1 s) → les tiers medium/slow échoient
  // et les relectures reprennent, sans redémarrage du collecteur.
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const f15 = isolatedNetwork();
  let if15 = 0, rt15 = 0;
  f15._setDeps({
    stats: async () => [],
    ifaces: async () => { if15++; return [OK_IFACE]; },
    gateway: async () => OK_GW,
    routes: async () => { rt15++; return OK_ROUTES; },
    wan: async () => ({ ip: null })
  });
  f15.configure({ fast: 100000, medium: 100000, slow: 100000 }); // profil lent
  await f15.collect();
  t('Profil lent : tout lu une fois', if15 === 1 && rt15 === 1);
  await f15.collect();
  t('Profil lent : rien re-lu (tiers non échus)', if15 === 1 && rt15 === 1);
  f15.configure({ fast: 1000, medium: 1000, slow: 1000 }); // profil temps réel
  await sleep(1100);
  await f15.collect();
  t('Changement de profil : nouvelles cadences appliquées (medium+slow échus → relecture)',
    if15 === 2 && rt15 === 2);
  delete require.cache[require.resolve('../src/main/collectors/network')];

  // ── 16. Changement de source réseau → aucun pic artificiel ───────────────
  // (tableau Fred) : chaîne Windows si → netadapter → netstat-e. Quand 'si'
  // cesse de répondre, la chaîne retombe sur 'netadapter' : les compteurs
  // ne sont pas comparables → remise à zéro → premier débit après le
  // changement à 0 (pas de pic depuis 500 → 900 MiB).
  const realPlatform16 = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    delete require.cache[require.resolve('../src/main/collectors/network')];
    const f16 = isolatedNetwork();
    let si16 = [{ iface: 'eth0', rx_bytes: 500 * 1048576, tx_bytes: 200 * 1048576 }];
    f16._setDeps({
      stats: async () => si16,
      adapterStats: async () => [{ iface: 'eth0', rx_bytes: 900 * 1048576, tx_bytes: 400 * 1048576 }],
      ifaces: async () => [OK_IFACE],
      gateway: async () => OK_GW,
      routes: async () => OK_ROUTES,
      wan: async () => ({ ip: null })
    });
    await f16.collect(); // source 'si', premier échantillon → débit 0
    t('Changement de source : source initiale = si', f16._statsSourceState().name === 'si');
    await sleep(650);
    si16 = [{ iface: 'eth0', rx_bytes: 510 * 1048576, tx_bytes: 200 * 1048576 }]; // +10 MiB
    const r16a = await f16.collect();
    t('Changement de source : débit normal avant bascule (si fonctionnel)',
      r16a.interfaces[0].rxMBs > 0 && r16a.interfaces[0].rxMBs < 100);
    await sleep(650); // dt > 0,5 s : sinon computeRates renvoie 0 même sans reset
    // 'si' tombe en panne → repli 'netadapter' (compteurs non comparables)
    f16._setDeps({ stats: async () => null });
    const r16b = await f16.collect();
    t('Changement de source : repli sur netadapter', f16._statsSourceState().name === 'netadapter');
    t('Changement de source : aucun pic artificiel (débit 0 après reset des compteurs)',
      r16b.ok === true && r16b.interfaces[0].rxMBs === 0 && r16b.interfaces[0].txMBs === 0);
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform16, configurable: true });
    delete require.cache[require.resolve('../src/main/collectors/network')];
  }

  console.log(`\n${pass} pass, ${fail} fail`);
  fs.rmSync(fakeUserData, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });