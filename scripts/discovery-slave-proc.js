'use strict';
// Esclave du test de découverte 2 processus (invoqué par test-discovery.js,
// audit 2026.12 P2-6). Se connecte au master parent par IP directe — vraie
// connexion TCP/WS inter-processus — et pousse un snapshot toutes les 500 ms.
//
// Variables d'env requises :
//   PULSUS_TEST_USERDATA  répertoire userData isolé (config.json du test)
//   PULSUS_MASTER_IP      IP du master parent
//   PULSUS_MASTER_PORT    port WS du master parent
//   PULSUS_MASTER_TOKEN   jeton d'authentification

const os = require('os');
// Nom unique pour que le master distingue cet esclave (le HELLO du slave
// utilise os.hostname() — forcé ici pour le test, cf. audit P2-6).
os.hostname = () => 'slave-2proc';

const userData = process.env.PULSUS_TEST_USERDATA;
if (!userData) { console.error('PULSUS_TEST_USERDATA requis'); process.exit(2); }

// Mock Electron minimal (config + logger n'en ont besoin que pour getPath)
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron', loaded: true,
  exports: {
    app: { getPath: () => userData, whenReady: () => Promise.resolve() },
    BrowserWindow: class { constructor() {} loadFile() {} on() {} destroy() {} isDestroyed() { return true; } },
    Tray: class { constructor() {} setToolTip() {} setContextMenu() {} },
    Menu: { buildFromTemplate: () => ({}) },
    ipcMain: { handle: () => {} },
    shell: { openExternal: () => {} },
    nativeImage: { createFromDataURL: () => ({}) }
  }
};

const config = require('../src/main/config');
config.set({
  mode: 'slave',
  masterIp: process.env.PULSUS_MASTER_IP || '127.0.0.1',
  port: parseInt(process.env.PULSUS_MASTER_PORT || '0', 10),
  masterToken: process.env.PULSUS_MASTER_TOKEN || '',
  pushIntervalMs: 500
});

const slave = require('../src/main/slave/client');
const fakeSnapshot = () => ({
  timestamp: Date.now(),
  host: { hostname: 'slave-2proc', platform: os.platform() },
  modules: {}
});

slave.onStatus(s => console.log('STATUS:', s.status, s.error || ''));
slave.start(fakeSnapshot);
console.log('SLAVE-2PROC STARTED');

process.on('SIGTERM', () => { try { slave.stop(); } catch { /* déjà arrêté */ } process.exit(0); });