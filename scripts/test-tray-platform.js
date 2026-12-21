'use strict';
// Régression P1 (audit 2026.12) : la barre système Windows utilisait
// tray.setTitle() — API réservée à macOS (@platform darwin dans les
// déclarations de types Electron, vérifié sur electron ^44). Sous Windows
// c'est un no-op : le mode « dans la barre » n'affichait rien et l'icône
// dynamique PNG n'était jamais générée. L'appel existait aussi à la
// désactivation du mode (config:set).
//
// Verrous :
//  1. trayBarPlan() — la décision par plateforme : 'title' uniquement pour
//     macOS + style « nombres » ; 'png' partout ailleurs (Windows, Linux,
//     macOS graph/les deux, plateformes inconnues) ;
//  2. garde statique : tout appel tray.setTitle() dans src/main/index.js
//     doit être gardé par une décision darwin (plan === 'title' issu de
//     trayBarPlan, ou process.platform === 'darwin') ;
//  3. anti-régression : aucun tray.setTitle() sous un garde win32
//     (l'ancien motif du bug).
const fs = require('fs');
const path = require('path');
const { trayBarPlan } = require(path.join(__dirname, '..', 'src', 'main', 'tray-bar.js'));

function fail(msg) { console.error('TEST FAILED — ' + msg); process.exit(1); }

// --- 1. matrice de décision par plateforme ----------------------------------
const STYLES = ['num', 'graph', 'both'];
for (const style of STYLES) {
  // Windows : jamais de texte natif (no-op) → icône PNG dynamique
  if (trayBarPlan('win32', style) !== 'png') fail(`win32/${style} : attendu 'png', reçu '${trayBarPlan('win32', style)}'`);
  // Linux : idem — icône PNG adaptée à l'environnement de bureau
  if (trayBarPlan('linux', style) !== 'png') fail(`linux/${style} : attendu 'png', reçu '${trayBarPlan('linux', style)}'`);
  // macOS : texte natif en style « nombres », icône PNG en styles graphiques
  if (trayBarPlan('darwin', 'num') !== 'title') fail('darwin/num : attendu \'title\'');
  if (trayBarPlan('darwin', 'graph') !== 'png') fail('darwin/graph : attendu \'png\'');
  if (trayBarPlan('darwin', 'both') !== 'png') fail('darwin/both : attendu \'png\'');
}
// Plateformes inconnues : repli sûr = icône PNG (jamais setTitle)
for (const p of ['', 'freebsd', 'android', 'openbsd']) {
  if (trayBarPlan(p, 'num') !== 'png') fail(`plateforme ${p || '(vide)'} : attendu 'png'`);
}

// --- 2/3. garde statique sur src/main/index.js -------------------------------
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
if (!src.includes("require('./tray-bar')")) fail("index.js n'utilise pas le module tray-bar.js");
const lines = src.split('\n');
const isCode = l => l.trim().length > 0 && !l.trim().startsWith('//') && !l.trim().startsWith('*');
const guardTokens = ["process.platform === 'darwin'", "trayBarPlan(process.platform, style) === 'title'"];
let setTitleCalls = 0;
for (let i = 0; i < lines.length; i++) {
  if (!isCode(lines[i]) || !lines[i].includes('tray.setTitle(')) continue;
  setTitleCalls++;
  // Garde : même ligne ou 10 lignes de code précédentes contenant un jeton
  // de décision darwin (le plan trayBarPlan ou le test plateforme direct).
  let gated = false;
  for (let j = i; j >= Math.max(0, i - 10); j--) {
    if (!isCode(lines[j])) continue;
    if (guardTokens.some(t => lines[j].includes(t))) { gated = true; break; }
  }
  if (!gated) fail(`ligne ${i + 1} : tray.setTitle() sans garde darwin — API réservée à macOS`);
  // Anti-régression : jamais sous un garde win32 (ancien motif du bug)
  for (let j = Math.max(0, i - 3); j < i; j++) {
    if (isCode(lines[j]) && lines[j].includes("process.platform === 'win32'")) {
      fail(`ligne ${i + 1} : tray.setTitle() sous un garde win32 — no-op sur cette plateforme`);
    }
  }
}
if (setTitleCalls < 2) fail(`attendu au moins 2 appels tray.setTitle() gardés (mode barre + désactivation), trouvé ${setTitleCalls}`);

console.log('PASS — trayBarPlan: title macOS uniquement ; ' + setTitleCalls + ' appels setTitle() gardés dans index.js');