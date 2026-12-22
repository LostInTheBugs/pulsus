'use strict';
// Sélection de la source de statistiques réseau — machine à états
// (revue Fred 2026.12) : mémorisation temporaire de la source fonctionnelle,
// réévaluation périodique de la source principale à expiration, réinitialisation
// des compteurs de référence au changement de source (pas de pics artificiels).
// Chaînes par OS : Windows si → Get-NetAdapterStatistics → netstat -e ;
// macOS netstat -ib → systeminformation (ne pas payer les deux méthodes) ;
// Linux systeminformation.
// Tests purs : toutes les sources injectées via _setDeps, plateforme simulée,
// aucun subprocess/réseau réel, pas d'Electron.
const path = require('path');
const os = require('os');
const fs = require('fs');

// Mock electron AVANT tout require des modules main.
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-stats-src-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const OK_IFACE = { iface: 'eth0', ifaceName: 'Realtek', type: 'ethernet', ip4: '10.0.0.8', ip6: null, mac: 'aa:bb', speed: 1000, operstate: 'up' };
const OK_GW = { iface: 'eth0', ip4: '10.0.0.1' };
const OK_ROUTES = [{ dest: 'default', gateway: '10.0.0.1', isDefault: true }];

const REAL_PLATFORM = process.platform;
function setPlatform(p) {
  // process.platform est en lecture seule : redéfinition de la propriété.
  Object.defineProperty(process, 'platform', { value: p, configurable: true, writable: true });
}

function freshNetwork() {
  delete require.cache[require.resolve('../src/main/collectors/network')];
  return require('../src/main/collectors/network');
}

// Injecte TOUTES les deps avec compteurs d'appels ; `beh` porte les
// comportements (mutables en cours de scénario : si cassé/réparé, etc.).
function inject(net, calls, beh) {
  net._setDeps({
    stats: async () => { calls.stats++; return beh.stats(); },
    ifaces: async () => { calls.ifaces++; return [OK_IFACE]; },
    gateway: async () => { calls.gateway++; return OK_GW; },
    routes: async () => { calls.routes++; return OK_ROUTES; },
    wan: async () => { calls.wan++; return { ip: '1.2.3.4', country: 'FR', city: 'Paris', isp: 'X' }; },
    adapterStats: async () => { calls.adapter++; return beh.adapter(); },
    netstatE: async () => { calls.netstatE++; return beh.netstatE(); },
    netstatIB: async () => { calls.netstatIB++; return beh.netstatIB(); }
  });
}
function newCalls() {
  return { stats: 0, ifaces: 0, gateway: 0, routes: 0, wan: 0, adapter: 0, netstatE: 0, netstatIB: 0 };
}

const MB = 1048576;
const st = (rx, tx) => ({ iface: 'eth0', rx_bytes: rx, tx_bytes: tx });

(async () => {
  const net0 = freshNetwork();

  // ── 0. Chaînes de sources par OS (spec Fred) ──────────────────────────────
  setPlatform('win32');
  t('chaîne Windows : si → netadapter → netstat -e',
    JSON.stringify(net0._statsChain()) === JSON.stringify(['si', 'netadapter', 'netstat-e']));
  setPlatform('darwin');
  t('chaîne macOS : netstat -ib → si (netstat d\'abord, si en secours)',
    JSON.stringify(net0._statsChain()) === JSON.stringify(['netstat-ib', 'si']));
  setPlatform('linux');
  t('chaîne Linux : si uniquement',
    JSON.stringify(net0._statsChain()) === JSON.stringify(['si']));

  // ── 1. Windows : si fonctionnel → source mémorisée 'si', aucun subprocess ──
  setPlatform('win32');
  {
    const net = freshNetwork();
    const calls = newCalls();
    let siRx = 0;
    inject(net, calls, {
      stats: async () => { siRx += MB; return [st(siRx, siRx / 2)]; },
      adapter: async () => { throw new Error('ne doit pas être appelées'); },
      netstatE: async () => { throw new Error('ne doit pas être appelées'); },
      netstatIB: async () => { throw new Error('ne doit pas être appelées'); }
    });
    await net.collect();
    t('win : si fonctionnel → source mémorisée si', net._statsSourceState().name === 'si');
    t('win : aucun subprocess quand si fonctionne',
      calls.adapter === 0 && calls.netstatE === 0 && calls.netstatIB === 0);
    await sleep(600);
    let snap = await net.collect();
    t('win : tick 2 → toujours si, débit présent',
      net._statsSourceState().name === 'si' && snap.interfaces[0].rxMBs > 0);
    t('win : tick 2 → toujours aucun subprocess',
      calls.adapter === 0 && calls.netstatE === 0 && calls.netstatIB === 0);
  }

  // ── 2. Windows : si cassé → Get-NetAdapterStatistics mémorisé, si non
  //      re-sondé pendant la fenêtre ; à expiration réévaluation → retour si ──
  {
    const net = freshNetwork();
    const calls = newCalls();
    let siBroken = true, siRx = 0, adRx = 0;
    inject(net, calls, {
      stats: async () => {
        if (siBroken) return [st(0, 0), st(0, 0)]; // perfmon cassé : octets à 0
        siRx += MB; return [st(siRx, siRx / 2)];
      },
      adapter: async () => { adRx += 4 * MB; return [st(adRx, adRx / 2)]; },
      netstatE: async () => null,
      netstatIB: async () => null
    });
    await net.collect();
    t('win : si cassé → bascule Get-NetAdapterStatistics mémorisé',
      net._statsSourceState().name === 'netadapter');
    await sleep(600);
    let snap = await net.collect();
    t('win : netadapter → débit lu', snap.interfaces[0].rxMBs > 0);
    t('win : fenêtre de mémorisation → si non re-sondé (stats == 1)', calls.stats === 1);
    await sleep(600);
    snap = await net.collect();
    t('win : fenêtre de mémorisation → si toujours non re-sondé (stats == 1)', calls.stats === 1);
    // Le perfmon est réparé : la réévaluation à expiration doit revenir à si.
    net._setStatsMemoryMs(150);
    siBroken = false;
    await sleep(200);
    snap = await net.collect();
    t('win : expiration → réévaluation → retour à si', net._statsSourceState().name === 'si');
    t('win : expiration → si re-sondé une fois (stats == 2)', calls.stats === 2);
    t('win : retour à si → compteurs réinitialisés (rxMBs == 0, pas de pic)',
      snap.interfaces[0].rxMBs === 0);
    await sleep(600);
    snap = await net.collect();
    t('win : retour à si → débits normaux au tick suivant', snap.interfaces[0].rxMBs > 0);
  }

  // ── 3. Windows : si + netadapter en panne → netstat -e agrégé, débits sur
  //      l'interface par défaut ; retour à si réparé → reset aussi ────────────
  {
    const net = freshNetwork();
    const calls = newCalls();
    let siBroken = true, nsRx = 0, nsTx = 0;
    inject(net, calls, {
      stats: async () => siBroken ? [st(0, 0)] : [st(MB, MB / 2)],
      adapter: async () => null, // Get-NetAdapterStatistics en panne
      netstatE: async () => { nsRx += 10 * MB; nsTx += 5 * MB; return { rx_bytes: nsRx, tx_bytes: nsTx }; },
      netstatIB: async () => null
    });
    let snap = await net.collect();
    t('win : si + netadapter en panne → repli netstat -e',
      net._statsSourceState().name === 'netstat-e');
    t('win : netstat -e → 1er tick sans débit (compteurs de référence)',
      snap.interfaces[0].rxMBs === 0);
    await sleep(600);
    snap = await net.collect();
    t('win : netstat -e → 2e tick : débit agrégé sur l\'interface par défaut',
      snap.interfaces[0].rxMBs > 0 && snap.interfaces[0].txMBs > 0
      && snap.interfaces[0].isDefault === true);
    t('win : netstat -e relu à chaque tick (source active)', calls.netstatE === 2);
    // Retour à si quand le perfmon est réparé : reset aussi côté prevNetstat.
    net._setStatsMemoryMs(150);
    siBroken = false;
    await sleep(200);
    snap = await net.collect();
    t('win : netstat -e → si réparé → retour à si + reset',
      net._statsSourceState().name === 'si');
    t('win : retour si → pas de débit parasite via netstat -e',
      snap.interfaces[0].rxMBs === 0);
  }

  // ── 4. Windows : toutes les sources en panne → dégradation propre ──────────
  {
    const net = freshNetwork();
    const calls = newCalls();
    inject(net, calls, {
      stats: async () => [st(0, 0)],
      adapter: async () => null,
      netstatE: async () => null,
      netstatIB: async () => null
    });
    const snap = await net.collect();
    t('win : toutes sources en panne → snapshot dégradé sans erreur',
      snap.ok === true && snap.interfaces.length === 1 && snap.interfaces[0].rxMBs === 0);
    t('win : toutes sources en panne → aucune source mémorisée',
      net._statsSourceState().name === null);
  }
  setPlatform(REAL_PLATFORM);

  // ── 5. macOS : netstat -ib en source directe — systeminformation jamais
  //      payé (Fred : éviter de payer systématiquement le coût des deux) ──────
  setPlatform('darwin');
  {
    const net = freshNetwork();
    const calls = newCalls();
    let ibRx = 0;
    inject(net, calls, {
      stats: async () => { calls.stats++; throw new Error('ne doit pas être appelée'); },
      adapter: async () => null,
      netstatE: async () => null,
      netstatIB: async () => { ibRx += 2 * MB; return [{ iface: 'eth0', rx_bytes: ibRx, tx_bytes: ibRx / 2 }]; }
    });
    await net.collect();
    t('macos : netstat -ib en source directe', net._statsSourceState().name === 'netstat-ib');
    t('macos : systeminformation jamais payé', calls.stats === 0);
    await sleep(600);
    let snap = await net.collect();
    t('macos : netstat -ib → débit', snap.interfaces[0].rxMBs > 0);
    t('macos : systeminformation toujours jamais appelé',
      calls.stats === 0 && calls.netstatIB === 2);
  }
  // netstat -ib en panne → systeminformation en secours
  {
    const net = freshNetwork();
    const calls = newCalls();
    let siRx = 0;
    inject(net, calls, {
      stats: async () => { siRx += MB; return [st(siRx, siRx / 2)]; },
      adapter: async () => null,
      netstatE: async () => null,
      netstatIB: async () => null
    });
    let snap = await net.collect();
    t('macos : netstat -ib en panne → secours systeminformation',
      net._statsSourceState().name === 'si' && snap.ok === true);
    await sleep(600);
    snap = await net.collect();
    t('macos : secours si → débit présent', snap.interfaces[0].rxMBs > 0);
  }
  // netstat -ib liste vide (parse sans interface) → secours si
  {
    const net = freshNetwork();
    const calls = newCalls();
    inject(net, calls, {
      stats: async () => [st(MB, MB / 2)],
      adapter: async () => null,
      netstatE: async () => null,
      netstatIB: async () => []
    });
    await net.collect();
    t('macos : netstat -ib vide → secours systeminformation',
      net._statsSourceState().name === 'si');
  }

  // ── 6. Linux : systeminformation conservé, aucun subprocess ────────────────
  setPlatform('linux');
  {
    const net = freshNetwork();
    const calls = newCalls();
    let siRx = 0;
    inject(net, calls, {
      stats: async () => { siRx += MB; return [st(siRx, siRx / 2)]; },
      adapter: async () => { calls.adapter++; return null; },
      netstatE: async () => { calls.netstatE++; return null; },
      netstatIB: async () => { calls.netstatIB++; return null; }
    });
    await net.collect();
    t('linux : systeminformation conservé comme source',
      net._statsSourceState().name === 'si');
    await sleep(600);
    const snap = await net.collect();
    t('linux : débit + aucun subprocess',
      snap.interfaces[0].rxMBs > 0 && calls.adapter === 0
      && calls.netstatE === 0 && calls.netstatIB === 0);
  }
  setPlatform(REAL_PLATFORM);

  // ── 7. Windows : latch SentBytes cassé → netstat -e consulté pour le TX ;
  //      changement de source → latch réinitialisé (pas de reconsultation) ────
  setPlatform('win32');
  {
    const net = freshNetwork();
    const calls = newCalls();
    let siBroken = false, siRx = 0, adRx = 0;
    inject(net, calls, {
      stats: async () => {
        if (siBroken) return [st(0, 0)];
        siRx += MB; return [st(siRx, 0)]; // SentBytes cassé → latch txBrokenWin
      },
      adapter: async () => { adRx += 2 * MB; return [st(adRx, adRx / 2)]; }, // TX sain
      netstatE: async () => ({ rx_bytes: 7 * MB, tx_bytes: 3 * MB }),
      netstatIB: async () => null
    });
    await net.collect(); // source si, latch posé, netstat -e consulté (TX)
    t('win : latch SentBytes cassé → netstat -e consulté pour le TX',
      calls.netstatE === 1);
    siBroken = true;
    let snap = await net.collect(); // si cassé → bascule netadapter (TX sain) → latch reset
    t('win : changement de source → latch réinitialisé (netstat -e non reconsulté)',
      calls.netstatE === 1);
    await sleep(600);
    snap = await net.collect(); // netadapter sain : le bloc TX ne doit plus tirer
    t('win : latch reset → netstat -e toujours non reconsulté (count == 1)',
      calls.netstatE === 1);
    t('win : après bascule → débit netadapter présent, reset sans pic',
      snap.interfaces[0].rxMBs > 0);
  }
  setPlatform(REAL_PLATFORM);

  console.log(`\n${pass} pass, ${fail} fail`);
  fs.rmSync(fakeUserData, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });