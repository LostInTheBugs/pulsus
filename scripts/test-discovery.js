'use strict';
// Test découverte + maître↔esclave (audit 2026.12 P2-6) — déterministe :
//  1. protocole UDP vérifié message par message : PULSUS_DISCOVER →
//     PULSUS_MASTER (+ SYSMON_MASTER legacy), réponse SANS jeton ;
//  2. esclave dans un SECOND PROCESSUS (vraie connexion TCP/WS inter-processus,
//     approbation automatique, snapshot reçu par le master) ;
//  3. découverte par broadcast sur la même machine (flux historique, ports libres).
//
// Ports libres (bind 0) au lieu de 8597/8598 figés : plus de conflits entre
// exécutions successives ou jobs CI parallèles.
// Run: node scripts/test-discovery.js

const path = require('path');
const os = require('os');
const fs = require('fs');
const dgram = require('dgram');
const net = require('net');
const { spawn } = require('child_process');

const ok = [];
const bad = [];
const check = (cond, msg) => {
  if (cond) { ok.push(msg); console.log('  ok:', msg); }
  else { bad.push(msg); console.error('  ECHEC:', msg); }
};

// Port TCP libre (bind 0 → libéré → réutilisé). Les espaces TCP et UDP sont
// distincts : un port libre en TCP peut porter un numéro identique en UDP.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitFor(fn, timeoutMs, intervalMs = 500) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      let r = null;
      try { r = fn(); } catch { /* master pas encore prêt */ }
      if (r) { clearInterval(iv); resolve(r); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('timeout ' + timeoutMs + ' ms')); }
    }, intervalMs);
  });
}

const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-test-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron', loaded: true,
  exports: {
    app: { getPath: () => fakeUserData, whenReady: () => Promise.resolve() },
    BrowserWindow: class { constructor() {} loadFile() {} on() {} destroy() {} isDestroyed() { return true; } },
    Tray: class { constructor() {} setToolTip() {} setContextMenu() {} },
    Menu: { buildFromTemplate: () => ({}) },
    ipcMain: { handle: () => {} },
    shell: { openExternal: () => {} },
    nativeImage: { createFromDataURL: () => ({}) }
  }
};

const config = require('../src/main/config');
const TOKEN = 'test-token-1234567890abcdef';

const master = require('../src/main/master/server');
const slave = require('../src/main/slave/client');

const fakeSnapshot = () => ({ timestamp: Date.now(), host: { hostname: 'slave-bcast', platform: 'linux' }, modules: {} });

let childOut = '';

async function main() {
  const wsPort = await freePort();
  const udpPort = await freePort();

  // bindAddress '0.0.0.0' : configuration réaliste d'un master exposé sur le
  // LAN (la défaut 127.0.0.1 est loopback seul — un esclave qui découvre le
  // master par broadcast se connecterait alors à son IP LAN et serait refusé).
  config.set({ mode: 'master', port: wsPort, masterIp: '', autoApproveSlaves: true, discoveryPort: udpPort, authToken: TOKEN, bindAddress: '0.0.0.0' });
  master.start({ getSnapshot: fakeSnapshot, onChange: () => {} });
  console.log(`master: ws 127.0.0.1:${wsPort} + udp ${udpPort} (découverte)`);

  // --- 1. Protocole UDP (le bind du master est asynchrone : on réessaie) ---
  const probe = () => new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const got = [];
    let settled = false;
    const done = err => { if (settled) return; settled = true; try { sock.close(); } catch { /* déjà fermé */ } err ? reject(err) : resolve(got); };
    sock.on('message', msg => { try { got.push(JSON.parse(msg.toString())); } catch { /* ignore */ } });
    sock.once('error', done);
    sock.send(Buffer.from(JSON.stringify({ type: 'PULSUS_DISCOVER', name: 'probe-test' })), udpPort, '127.0.0.1');
    setTimeout(() => done(got.length ? null : new Error('aucune réponse UDP en 2 s')), 2000);
  });
  await new Promise(r => setTimeout(r, 300)); // laisse le bind UDP s'établir
  let replies = [];
  for (let i = 0; i < 6; i++) {
    try { replies = await probe(); break; }
    catch { await new Promise(r => setTimeout(r, 300)); }
  }
  const types = replies.map(r => r.type);
  check(types.includes('PULSUS_MASTER'), 'réponse PULSUS_MASTER reçue');
  check(types.includes('SYSMON_MASTER'), 'réponse legacy SYSMON_MASTER reçue');
  const pm = replies.find(r => r.type === 'PULSUS_MASTER');
  check(!!pm && pm.port === wsPort, `PULSUS_MASTER.port = port du master (${wsPort}, reçu ${pm ? pm.port : '—'})`);
  check(!replies.some(r => JSON.stringify(r).includes(TOKEN)), 'réponse UDP sans jeton (découverte publique)');

  // --- 2. Esclave dans un second processus (IP directe, approba auto) ---
  const childUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-slave2-'));
  const child = spawn(process.execPath, [path.join(__dirname, 'discovery-slave-proc.js')], {
    env: {
      ...process.env,
      PULSUS_TEST_USERDATA: childUserData,
      PULSUS_MASTER_IP: '127.0.0.1',
      PULSUS_MASTER_PORT: String(wsPort),
      PULSUS_MASTER_TOKEN: TOKEN
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { childOut += d; });
  child.stderr.on('data', d => { childOut += d; });

  try {
    const s2 = await waitFor(() => {
      const s = master.listSlaves().find(x => x.hostname === 'slave-2proc' || x.name === 'slave-2proc');
      return s && s.status === 'approved' && s.connected && s.snapshot ? s : null;
    }, 20000);
    check(!!s2, 'esclave 2e processus : connecté + approuvé automatiquement');
    check(!!s2.snapshot && s2.snapshot.host.hostname === 'slave-2proc', 'snapshot poussé par le 2e processus reçu par le master');
    check(s2.ip === '127.0.0.1', `ip du 2e processus = ${s2.ip}`);
  } catch (e) {
    check(false, 'esclave 2e processus : ' + e.message);
  }
  try { child.kill('SIGTERM'); } catch { /* déjà mort */ }

  // --- 3. Broadcast même machine (autoApprove off → validation manuelle) ---
  // Nom unique pour le master (le HELLO du slave utilise os.hostname()).
  os.hostname = () => 'slave-bcast';
  config.set({ autoApproveSlaves: false });
  const slaveStatuses = [];
  slave.onStatus(s => slaveStatuses.push(s.status));
  config.set({ mode: 'slave', masterIp: '', port: wsPort, pushIntervalMs: 1000, masterToken: TOKEN, discoveryPort: udpPort });
  setTimeout(() => slave.start(fakeSnapshot), 300);

  try {
    let approved = false;
    const s3 = await waitFor(() => {
      const s = master.listSlaves().find(x => x.hostname === 'slave-bcast' || x.name === 'slave-bcast');
      if (s && s.status === 'pending' && !approved) { master.setSlaveStatus(s.id, 'approved'); approved = true; console.log('  → esclave broadcast validé manuellement'); }
      return s && s.status === 'approved' && s.connected && s.snapshot ? s : null;
    }, 15000);
    check(approved, 'esclave broadcast passé par pending → approbation manuelle');
    check(!!s3.snapshot, 'esclave broadcast : snapshot reçu');
    console.log('  statuts esclave:', slaveStatuses.join(' → '));
  } catch (e) {
    console.log('  statuts esclave:', slaveStatuses.join(' → '));
    check(false, 'découverte broadcast: ' + e.message + ' | slaves: ' + JSON.stringify(master.listSlaves().map(x => ({ name: x.name, status: x.status, connected: x.connected }))));
  } finally {
    try { slave.stop(); } catch { /* déjà arrêté */ }
    master.stop();
  }

  console.log('CHECKS:', ok.length, 'réussis,', bad.length, 'échoués');
  if (bad.length) { console.error('--- sortie du 2e processus ---'); console.error(childOut); process.exit(1); }
  console.log('TEST PASSED');
  process.exit(0);
}

main().catch(e => {
  console.error('TEST FAILED —', e.message);
  if (childOut) { console.error('--- sortie du 2e processus ---'); console.error(childOut); }
  process.exit(1);
});