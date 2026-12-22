'use strict';
// Cadences internes du collecteur network (audit perf 2026.12, lot E).
// Tests purs : sources externes injectées via _setDeps — aucun appel système,
// aucun appel réseau (wan stubbé), pas d'Electron.
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require des modules main.
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-net-cadence-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

const network = require('../src/main/collectors/network');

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

  // ── 2. Tick 2 (+300 ms) : seules les stats (fast) tournent ────────────────
  await sleep(300);
  snap = await network.collect();
  t('tick 2 (+300 ms) : stats re-appelées, métadonnées réutilisées',
    calls.stats === 2 && calls.ifaces === 1 && calls.gateway === 1 && calls.routes === 1);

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
  // Instance fraîche (state vierge) + fetch stubbé : prouve que wanFetchedAt
  // est bien posé (bug détecté par l'instrumentation : jamais assigné →
  // fetch sortant à chaque tick). Collecte réelle, réseau stubbé.
  delete require.cache[require.resolve('../src/main/collectors/network')];
  const fresh = require('../src/main/collectors/network');
  let fetches = 0;
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    fetches++;
    return { json: async () => String(url).includes('ip-api')
      ? { status: 'success', country: 'FR', city: 'Paris', isp: 'Test' }
      : { ip: '203.0.113.7' } };
  };
  await fresh.collect();
  const fetchesAfter1 = fetches;
  await fresh.collect();
  t('cache WAN 1 h : pas de 2e fetch si l\'IP est en cache',
    fetchesAfter1 >= 1 && fetches === fetchesAfter1);
  global.fetch = realFetch;
  delete require.cache[require.resolve('../src/main/collectors/network')];

  console.log(`\n${pass} pass, ${fail} fail`);
  fs.rmSync(fakeUserData, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });