'use strict';
// Revue 2026-12-24 — réinitialiser la config d'un slave envoyait des `null`,
// persistés par le slave : setInterval(…, null) → ~900 snapshots/s.
//  1. le master envoie les valeurs par défaut, même si le slave était hors ligne ;
//  2. le slave ignore les `null` (ancien master) et les valeurs invalides ;
//  3. un config.json déjà abîmé est réparé à la lecture.
const path = require('path');
const os = require('os');
const fs = require('fs');
const { WebSocket, WebSocketServer } = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-reset-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron', loaded: true,
  exports: { app: { getPath: () => dir, getVersion: () => '2026.12.006' } }
};
// 3. config abîmée par le bug, présente AVANT le premier chargement
fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ pushIntervalMs: null, logLevel: null, port: 99999 }));
const config = require('../src/main/config');
const D = config.DEFAULTS;

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (label, cond) => { console.log(label + ':', cond ? 'OK' : 'FAIL'); if (!cond) failures++; };

(async () => {
  const c = config.load();
  check('config abîmée réparée', c.pushIntervalMs === D.pushIntervalMs && c.logLevel === D.logLevel && c.port === 65535);

  // 1. côté master
  const master = require('../src/main/master/server');
  config.set({ mode: 'master', port: 8741, discoveryPort: 8742, authToken: 't', autoApproveSlaves: true });
  master.start({ getSnapshot: () => null, onChange: () => {} });
  await sleep(200);
  const join = async () => {
    const got = [];
    const ws = new WebSocket('ws://127.0.0.1:8741/ws?token=t');
    ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'config') got.push(m.config); });
    await new Promise(r => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', name: 's', hostname: 's' }));
    await sleep(150);
    return { ws, got };
  };
  const RESET = { modules: null, pushIntervalMs: null, logLevel: null };
  const isDefault = p => !!p && p.pushIntervalMs === D.pushIntervalMs && p.logLevel === D.logLevel && p.modules.gpu === true;
  let s = await join();
  const id = master.listSlaves()[0].id;
  master.setSlaveConfig(id, { modules: { gpu: false }, pushIntervalMs: 9000, logLevel: 'debug' });
  master.setSlaveConfig(id, RESET);
  await sleep(150);
  check('reset en ligne → valeurs par défaut', isDefault(s.got.at(-1)));
  check('reset → plus de config distante', master.listSlaves()[0].remoteConfig === null);
  s.ws.close();
  await sleep(100);
  master.setSlaveConfig(id, { pushIntervalMs: 9000 });
  master.setSlaveConfig(id, RESET);
  s = await join();
  check('reset hors ligne → appliqué au retour', isDefault(s.got[0]));
  s.ws.close();
  s = await join();
  check('reset envoyé une seule fois', s.got.length === 1 && s.got[0].pushIntervalMs === undefined);
  s.ws.close();
  master.stop();

  // 2. côté slave, face à un ancien master
  const slave = require('../src/main/slave/client');
  let n = 0;
  const wss = new WebSocketServer({ port: 8743 });
  const conn = new Promise(r => wss.on('connection', w => { w.on('message', d => { if (JSON.parse(d).type === 'snapshot') n++; }); r(w); }));
  config.set({ mode: 'slave', masterIp: '127.0.0.1', port: 8743, pushIntervalMs: 500 });
  slave.start(() => ({ timestamp: Date.now(), modules: {} }));
  const w = await conn;
  w.send(JSON.stringify({ type: 'config', config: { syncMode: 'push', ...RESET } }));
  await sleep(100);
  n = 0;
  await sleep(2000);
  check(`null ignorés, pas d'emballement (${n} snapshots en 2 s)`, n >= 2 && n <= 6);
  check('cadence conservée', config.load().pushIntervalMs === 500);
  w.send(JSON.stringify({ type: 'config', config: { pushIntervalMs: 1, logLevel: 'x', modules: { cpu: 'non', gpu: false, inconnu: true } } }));
  await sleep(100);
  const f = config.load();
  check('valeurs invalides bornées ou ignorées', f.pushIntervalMs === 250 && f.logLevel === D.logLevel && f.modules.cpu === true && f.modules.gpu === false && !('inconnu' in f.modules));

  console.log(failures ? 'TEST FAILED' : 'TEST PASSED (remote reset sends defaults, slave rejects invalid values)');
  process.exit(failures ? 1 : 0);
})();
