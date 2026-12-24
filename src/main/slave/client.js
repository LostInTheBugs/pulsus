'use strict';
// Slave : découverte du master (broadcast UDP ou IP directe), puis
// connexion WebSocket et push des snapshots.

const dgram = require('dgram');
const { WebSocket } = require('ws');
const config = require('../config');
const logger = require('../logger');
const pkg = require('../../../package.json');
const os = require('os');

// Compat : les anciens appels dlog() passent par le logger central
function dlog(...args) { logger.debug('slave', ...args); }

let ws = null;
let timer = null;
let reconnectTimer = null;
let getSnapshot = null;
let discoveredMaster = null;
let statusListeners = [];
let configListeners = [];
let discovering = false;
let rejected = false;
let syncMode = 'push';

// Broadcasts de sous-réseau (multi-interfaces, plus fiable que 255.255.255.255 seul)
function subnetBroadcasts() {
  const addrs = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const i of ifaces[name] || []) {
      if (i.family === 'IPv4' && !i.internal) {
        const ip = i.address.split('.').map(Number);
        const mask = (i.netmask || '255.255.255.0').split('.').map(Number);
        addrs.push(ip.map((o, n) => (o | (~mask[n] & 255))).join('.'));
      }
    }
  }
  addrs.push('255.255.255.255');
  return [...new Set(addrs)];
}

function broadcastDiscovery() {
  return new Promise(resolve => {
    const sock = dgram.createSocket('udp4');
    const cfg = config.load();
    const payload = JSON.stringify({ type: 'PULSUS_DISCOVER', name: os.hostname() });
    sock.on('message', (msg, rinfo) => {
      try {
        const reply = JSON.parse(msg.toString());
        // Compat transition : les maîtres < 2026.09.001 répondent encore SYSMON_MASTER
        if (reply.type === 'PULSUS_MASTER' || reply.type === 'SYSMON_MASTER') {
          discoveredMaster = { ip: rinfo.address, port: reply.port };
          sock.close();
          resolve(discoveredMaster);
        }
      } catch { /* ignore */ }
    });
    // Sans handler, une erreur UDP n'est pas interceptée
    sock.on('error', e => {
      dlog('discovery error:', e.code || e.message);
      try { sock.close(); } catch { /* déjà fermé */ }
      resolve(null);
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      for (const target of subnetBroadcasts()) {
        sock.send(payload, 0, payload.length, cfg.discoveryPort, target, () => { /* cible injoignable : on tente les autres */ });
      }
      dlog('discovery broadcast sent, targets:', subnetBroadcasts().join(','));
      // timeout de découverte : 2.5s puis abandon
      setTimeout(() => { try { sock.close(); } catch {} resolve(null); }, 2500);
    });
  });
}

function notifyStatus(status, extra) {
  dlog('status →', status, extra ? JSON.stringify(extra) : '');
  for (const l of statusListeners) l({ status, ...extra });
}

// Config poussée par le master (modules, cadence, niveau de logs, syncMode).
// Seuls ces champs, validés par config.sanitizeRemote, sont acceptés — jamais mode/masterIp (pas de boucle).
function applyRemoteConfig(cfgPatch, sock) {
  const clean = config.sanitizeRemote(cfgPatch);
  if (!Object.keys(clean).length) return;
  dlog('remote config applied:', JSON.stringify(clean));
  config.set(clean);
  if (clean.syncMode) syncMode = clean.syncMode;
  // Redémarrer le push avec la nouvelle cadence
  const cfg = config.load();
  if (timer) { clearInterval(timer); timer = null; }
  if (sock && sock.readyState === WebSocket.OPEN) {
    timer = setInterval(() => {
      if (ws !== sock) return;
      const snap = getSnapshot ? getSnapshot() : null;
      if (sock.readyState !== WebSocket.OPEN) return;
      if (syncMode !== 'pull' && snap) sock.send(JSON.stringify({ type: 'snapshot', data: snap }));
      const logs = logger.drain();
      if (logs.length) sock.send(JSON.stringify({ type: 'logs', logs }));
    }, cfg.pushIntervalMs);
  }
  for (const l of configListeners) l(clean);
}

// Ré-découverte du master si l'IP n'est pas configurée en dur :
// le master a pu démarrer après nous, changer d'adresse, ou le broadcast
// a pu se perdre (pare-feu, réseau). À chaque cycle de reconnexion.
async function refreshDiscovery() {
  const cfg = config.load();
  if (cfg.masterIp || discovering) return;
  discovering = true;
  try {
    const m = await broadcastDiscovery();
    if (m) { dlog('master discovered at', m.ip + ':' + m.port); }
  } catch { /* ignore */ }
  finally { discovering = false; }
}

function connect() {
  if (rejected) return;
  const cfg = config.load();
  const target = cfg.masterIp || (discoveredMaster ? discoveredMaster.ip : null);
  if (!target) {
    notifyStatus('no-master');
    // Aucun master connu → on re-découvre à chaque cycle, puis on retente
    (async () => {
      await refreshDiscovery();
      if (discoveredMaster) connect();
      else scheduleReconnect();
    })();
    return;
  }
  const port = discoveredMaster && !cfg.masterIp ? discoveredMaster.port : cfg.port;
  // Le jeton du master est exigé depuis 2026.08.045 (T2) : passé en query
  // string (validé côté master avant tout traitement de message)
  const url = `ws://${target}:${port}/ws${cfg.masterToken ? '?token=' + encodeURIComponent(cfg.masterToken) : ''}`;
  // L'URL ne doit JAMAIS être journalisée avec sa query string : le jeton du
  // master finirait dans pulsus-debug.log (exploitable dès que logLevel=debug)
  const urlForLog = url.split('?')[0];
  notifyStatus('connecting', { url: urlForLog });
  let sock;
  try {
    sock = new WebSocket(url);
    ws = sock;
  } catch (e) {
    dlog('websocket creation failed:', e.message);
    ws = null;
    scheduleReconnect();
    return;
  }
  // Chaque handler est lié à SA socket (sock) et vérifie qu'elle est toujours
  // la socket courante : après un stop/start (ex. Enregistrer dans les
  // paramètres), les événements de l'ancienne socket ne doivent pas toucher
  // l'état de la nouvelle (crash ws.send sur null, timer tué, reconnexion).
  sock.on('open', () => {
    if (ws !== sock) { try { sock.close(); } catch { /* ignore */ } return; }
    notifyStatus('connected', { url: urlForLog });
    sock.send(JSON.stringify({
      type: 'hello',
      name: os.hostname(),
      hostname: os.hostname(),
      platform: process.platform,
      version: pkg.version,
      token: config.load().masterToken || undefined
    }));
    timer = setInterval(() => {
      if (ws !== sock) return;
      const snap = getSnapshot ? getSnapshot() : null;
      if (sock.readyState !== WebSocket.OPEN) return;
      // En mode 'pull', c'est le master qui demande (pas de push périodique)
      if (syncMode !== 'pull' && snap) sock.send(JSON.stringify({ type: 'snapshot', data: snap }));
      // Logs non encore envoyés → centralisés chez le master
      const logs = logger.drain();
      if (logs.length) sock.send(JSON.stringify({ type: 'logs', logs }));
    }, cfg.pushIntervalMs);
  });
  sock.on('message', raw => {
    if (ws !== sock) return;
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'welcome') {
        notifyStatus('validated', { status: msg.status, id: msg.id });
        if (msg.status === 'rejected') { rejected = true; disconnect(); }
      } else if (msg.type === 'status') {
        // Le master a changé notre statut (validation manuelle / rejet)
        notifyStatus('validated', { status: msg.status, id: msg.id });
        if (msg.status === 'rejected') { rejected = true; disconnect(); }
      } else if (msg.type === 'config' && msg.config) {
        applyRemoteConfig(msg.config, sock);
      } else if (msg.type === 'pull') {
        // Le master demande un snapshot immédiat (mode pull/both)
        const snap = getSnapshot ? getSnapshot() : null;
        if (snap && sock.readyState === WebSocket.OPEN) {
          sock.send(JSON.stringify({ type: 'snapshot', data: snap }));
        }
      }
    } catch { /* ignore */ }
  });
  sock.on('error', e => {
    if (ws !== sock) return;
    dlog('websocket error:', e && e.message ? e.message : e);
    // 'close' suit toujours 'error' → c'est lui qui planifie la reconnexion
  });
  sock.on('close', () => {
    if (ws !== sock) return; // vieille socket (stop/restart) → ne rien toucher
    if (timer) { clearInterval(timer); timer = null; }
    ws = null;
    notifyStatus('disconnected');
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (rejected) return;
  if (reconnectTimer || ws) return;
  dlog('scheduling reconnect in 10s');
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    await refreshDiscovery();
    connect();
  }, 10000);
}

function disconnect() {
  if (timer) { clearInterval(timer); timer = null; }
  if (ws) {
    const old = ws;
    ws = null; // évite que 'close' planifie une reconnexion pendant un arrêt volontaire
    try { old.close(); } catch { /* ignore */ }
  }
}

function start(snapshotFn) {
  getSnapshot = snapshotFn;
  rejected = false;
  (async () => {
    const cfg = config.load();
    if (!cfg.masterIp) {
      discoveredMaster = await broadcastDiscovery();
      if (discoveredMaster) dlog('master discovered at', discoveredMaster.ip + ':' + discoveredMaster.port);
    }
    connect();
  })();
}

function stop() {
  disconnect();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}

function onStatus(cb) { statusListeners.push(cb); }
function onConfig(cb) { configListeners.push(cb); }

module.exports = { start, stop, onStatus, onConfig };
