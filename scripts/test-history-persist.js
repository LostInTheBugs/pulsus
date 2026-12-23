'use strict';
// Régression P1 (audit 2026.12) : la sauvegarde de l'historique était un
// debounce de 15 s REPOUSSÉ à chaque échantillon — avec une collecte continue
// (1/s), le fichier history.json n'était jamais écrit (reproduit : 18 s de
// collecte → aucun fichier ; 16 s d'arrêt → fichier créé).
// Verrou : 17 s de collecte continue → history.json doit exister, être un
// JSON valide avec des échantillons complets, aucune écriture partielle
// (.tmp) ne doit subsister, et le handler before-quit doit vider l'historique.
const path = require('path');
const os = require('os');
const fs = require('fs');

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
config.set({ mode: 'standalone', historyEnabled: true, pushIntervalMs: 250, historyMinutes: 10 });
const history = require('../src/main/history');
history.reset();

const HOST = 'persist-test';
const snap = ts => ({
  timestamp: ts,
  host: { hostname: HOST },
  // `at` par module : parité avec les snapshots réels (chaque collecte horodatée)
  modules: { cpu: { ok: true, usage: 12, at: ts }, memory: { ok: true, usagePct: 33, at: ts } }
});

// 17 s de collecte continue à ~2,5 Hz — le flux ne s'arrête jamais.
// (Le debounce défectueux ne se déclencherait jamais : c'est le cas rouge.)
const t0 = Date.now();
const iv = setInterval(() => {
  history.record(HOST, snap(Date.now()));
  if (Date.now() - t0 < 17000) return;
  clearInterval(iv);

  let fail = null;
  let count = 0;
  try {
    const data = JSON.parse(fs.readFileSync(history.historyPath(), 'utf8'));
    const buf = data[HOST];
    if (!Array.isArray(buf) || buf.length < 20) fail = `buffer inattendu (${buf ? buf.length : 'absent'} échantillons)`;
    else {
      count = buf.length;
      if (buf.some(s => !s || !s.ts || s.cpu == null || s.mem == null)) fail = 'échantillon malformé dans history.json';
    }
  } catch (e) {
    fail = 'history.json absent ou illisible après 17 s de collecte continue : ' + e.message;
  }

  // Écriture atomique : aucun fichier temporaire résiduel
  if (!fail) {
    const leftovers = fs.readdirSync(path.dirname(history.historyPath()))
      .filter(f => f.startsWith(path.basename(history.historyPath()) + '.tmp'));
    if (leftovers.length) fail = `écritures partielles résiduelles : ${leftovers.join(', ')}`;
  }

  // Sauvegarde finale à la fermeture : le handler before-quit doit appeler
  // history.flush() (comme logger.flushSync()) — sinon perte au redémarrage.
  if (!fail) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
    const at = src.indexOf("app.on('before-quit'");
    if (at < 0) fail = "handler before-quit introuvable dans index.js";
    else if (!/history\.flush\(\)/.test(src.slice(at, at + 400))) fail = 'before-quit ne vide pas l\'historique (history.flush absent)';
  }

  if (fail) {
    console.error('TEST FAILED — ' + fail);
    process.exit(1);
  }
  console.log(`HISTORY PERSIST: ${count} échantillons persistés après 17 s de collecte continue`);
  console.log('TEST PASSED (history saved periodically during continuous collection)');
  process.exit(0);
}, 400);