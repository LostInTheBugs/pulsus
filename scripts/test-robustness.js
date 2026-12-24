'use strict';
// Revue 2026-12-24 — le master doit survivre à :
//  1. un en-tête Host invalide, sans jeton (l'exception bloquait l'application) ;
//  2. des messages WebSocket mal formés ;
//  3. un port HTTP déjà utilisé (arrêt propre + onError, puis redémarrage) ;
//  4. un port de découverte UDP déjà utilisé (le master reste joignable).
const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const dgram = require('dgram');
const { WebSocket } = require('ws');

const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-robust-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron', loaded: true,
  exports: { app: { getPath: () => fakeUserData, getVersion: () => '2026.12.006' } }
};
const config = require('../src/main/config');
const master = require('../src/main/master/server');

const TOKEN = 'robust-token';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (label, cond) => { console.log(label + ':', cond ? 'OK' : 'FAIL'); if (!cond) failures++; };
process.on('uncaughtException', e => { console.error('TEST FAILED — exception non interceptée :', e.message); process.exit(1); });

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const raw = (port, text) => new Promise(resolve => {
  let out = '';
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  s.on('data', d => { out += d; });
  s.on('error', () => resolve(out));
  s.on('close', () => resolve(out));
  setTimeout(() => s.destroy(), 400);
});
const status = async port => {
  try { return (await fetch(`http://127.0.0.1:${port}/api/status?token=${TOKEN}`)).status; } catch { return 0; }
};

(async () => {
  const port = await freePort();
  config.set({ mode: 'master', port, discoveryPort: await freePort(), authToken: TOKEN });
  let error = null;
  const opts = { getSnapshot: () => null, onChange: () => {}, onError: e => { error = e; } };
  master.start(opts);
  await sleep(200);

  // 1. requêtes HTTP mal formées
  const badHost = await raw(port, 'GET / HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n');
  check('Host invalide → 401 (jeton exigé), pas de plantage', badHost.startsWith('HTTP/1.1 401'));
  const badUrl = await raw(port, 'GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  check('URL invalide → 400', badUrl.startsWith('HTTP/1.1 400'));
  await raw(port, 'GET /ws HTTP/1.1\r\nHost: a b\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  check('le master répond toujours', await status(port) === 200);
  const hist = await fetch(`http://127.0.0.1:${port}/api/history?token=${TOKEN}`);
  check('historique avant la première collecte → 200', hist.status === 200);

  // 2. messages WebSocket mal formés
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${TOKEN}`);
  await new Promise(r => ws.on('open', r));
  config.set({ autoApproveSlaves: true });
  for (const m of ['null', '1', '{', '{"type":"hello","name":"x","hostname":"x"}', '{"type":"snapshot","data":null}', '{"type":"logs","logs":{"length":3}}']) ws.send(m);
  await sleep(200);
  check('messages WebSocket mal formés ignorés', await status(port) === 200);
  ws.close();
  master.stop();

  // 3. port HTTP occupé
  const blocker = net.createServer();
  const busy = await new Promise(r => blocker.listen(0, '127.0.0.1', () => r(blocker.address().port)));
  config.set({ port: busy });
  master.start(opts);
  await sleep(200);
  check('port occupé → onError(EADDRINUSE)', !!error && error.code === 'EADDRINUSE');
  config.set({ port });
  master.start(opts);
  await sleep(200);
  check('redémarrage après changement de port', await status(port) === 200);
  master.stop();
  blocker.close();

  // 4. port UDP occupé
  const udp = dgram.createSocket('udp4');
  await new Promise(r => udp.bind(0, r));
  config.set({ discoveryPort: udp.address().port });
  master.start(opts);
  await sleep(200);
  check('port UDP occupé → master joignable', await status(port) === 200);
  master.stop();
  udp.close();

  console.log(failures ? 'TEST FAILED' : 'TEST PASSED (master survives malformed input and busy ports)');
  process.exit(failures ? 1 : 0);
})();
