'use strict';
// Intégration collect() → computeNextMs (revue Fred 2026.12).
//
// Les tests unitaires de test-vms-cadence.js vérifiaient computeNextMs avec
// des objets construits selon les propriétés ATTENDUES (docker, hv, vmware,
// vbox, qemu) — le défaut passait inaperçu parce que collect() transmettait
// { docker, hv, vw, vb, q } : VMware/VirtualBox/QEMU ne déclenchaient jamais
// la cadence medium (restait au tier slow).
//
// Ce test simule les appels système (exec, systeminformation, fs, plateforme)
// et exécute le VRAI collect() : la cadence proposée est vérifiée par
// technologie. Reproduit la scène Fred : Windows, VM VMware active, pas de
// Docker ni Hyper-V → nextMs doit être medium, pas slow.

const path = require('path');
const os = require('os');
const fs = require('fs');

// ── Stubs posés AVANT le require de vms (il déstructure exec au chargement) ──
let execMap = {}; // préfixe de commande → sortie simulée ; défaut : ''
const capturedCmds = []; // commandes complètes reçues (contrats PowerShell)
const realExec = require('child_process').exec;
require('child_process').exec = function (cmd, opts, cb) {
  capturedCmds.push(String(cmd));
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  for (const [prefix, out] of Object.entries(execMap)) {
    if (String(cmd).startsWith(prefix)) { setTimeout(() => cb(null, out, ''), 0); return; }
  }
  setTimeout(() => cb(null, '', ''), 0);
};

// systeminformation stubé (vms n'utilise que dockerInfo/dockerAll).
let siState = { dockerInfo: null, dockerAll: [] };
const siPath = require.resolve('systeminformation');
require.cache[siPath] = {
  id: siPath, filename: siPath, loaded: true,
  exports: {
    dockerInfo: async () => siState.dockerInfo,
    dockerAll: async () => siState.dockerAll
  }
};

// fs.readFileSync : /proc et /sys simulés (test hermetique).
const fauxFiles = {};
const realRead = fs.readFileSync;
fs.readFileSync = function (p, ...rest) {
  const key = String(p);
  if (key in fauxFiles) return fauxFiles[key];
  return realRead.call(fs, p, ...rest);
};

// Mock electron (robustesse : vms ne l'exige pas aujourd'hui).
const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsus-vms-collect-'));
require.cache[require.resolve('electron')] = {
  id: 'electron', filename: 'electron.js', loaded: true,
  exports: { app: { getPath: () => fakeUserData } }
};

const vms = require('../src/main/collectors/vms');

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}`); }
}

const ORIG_PLATFORM = process.platform;
function setPlatform(p) {
  Object.defineProperty(process, 'platform', { value: p, configurable: true, writable: true });
}
const TIERS = vms.getTierMs(); // module frais : { fast: 1000, medium: 5000, slow: 30000 }

(async () => {
  // ── 1. Reproduction Fred : Windows, VM VMware active, ni Docker ni Hyper-V ──
  setPlatform('win32');
  execMap = {
    'tasklist': '"vmware-vmx.exe","1234","Console","1","100,000 K"\n',
    'wmic': 'WorkingSetSize=2147483648\r\n'
  };
  siState = { dockerInfo: null, dockerAll: [] };
  let r = await vms.collect();
  t('repro Fred : VMware Workstation détectée',
    r.ok && r.vms.length === 1 && r.vms[0].engine === 'VMware Workstation');
  t('repro Fred : nom "1 VM(s) en cours"',
    r.vms[0] && r.vms[0].name === '1 VM(s) en cours' && r.vms[0].state === 'running');
  t('repro Fred : mémoire vmware-vmx (wmic) rapportée',
    r.vms[0] && r.vms[0].memory === 2147483648);
  t('repro Fred : docker absent', r.docker && r.docker.present === false);
  t('repro Fred : nextMs = medium (défaut 5 s) — RÉGRESSION vw→vmware',
    r.nextMs === TIERS.medium);

  // ── 2. VirtualBox active (linux) ──
  setPlatform('linux');
  execMap = {
    'VBoxManage': 'Name:          vmbox1\n\nState:           running\n\nMemory size:      4096MB\nNumber of CPUs:   2\n\n'
  };
  siState = { dockerInfo: null, dockerAll: [] };
  r = await vms.collect();
  t('VirtualBox : VM détectée (engine/nom/cpus/mémoire)',
    r.ok && r.vms.length === 1 && r.vms[0].engine === 'VirtualBox' &&
    r.vms[0].name === 'vmbox1' && r.vms[0].cpus === 2 && r.vms[0].memory === 4096 * 1024 * 1024);
  t('VirtualBox : nextMs = medium — RÉGRESSION vb→vbox', r.nextMs === TIERS.medium);

  // ── 3. QEMU actif (linux) ──
  execMap = {
    'pgrep -a qemu-system': '4321 /usr/bin/qemu-system-x86_64 -name guestvm -m 2048 -smp 2\n'
  };
  r = await vms.collect();
  t('QEMU : VM détectée (engine/nom/cpus/mémoire)',
    r.ok && r.vms.length === 1 && r.vms[0].engine === 'QEMU/KVM' &&
    r.vms[0].name === 'guestvm' && r.vms[0].cpus === 2 && r.vms[0].memory === 2048 * 1024 * 1024);
  t('QEMU : nextMs = medium — RÉGRESSION q→qemu', r.nextMs === TIERS.medium);

  // ── 4. Docker avec conteneurs actifs (linux) ──
  execMap = {};
  siState = {
    dockerInfo: { serverVersion: '24.0.7', containersRunning: 2, containers: 3, images: 5 },
    dockerAll: [
      { name: 'c1', state: 'running', cpuPercent: 1.5, memUsage: 1048576, netIO: { rx: 10, tx: 20 } },
      { name: 'c2', state: 'exited', cpuPercent: 0, memUsage: 0, netIO: { rx: 0, tx: 0 } }
    ]
  };
  r = await vms.collect();
  t('Docker : présent, 2 actifs, conteneurs running uniquement',
    r.ok && r.docker.present && r.docker.running === 2 &&
    r.docker.containers.length === 1 && r.docker.containers[0].name === 'c1');
  t('Docker : tx (netIO.tx → wx compat systeminformation 5.x)',
    r.docker.containers[0].tx === 20 && r.docker.containers[0].rx === 10);
  t('Docker : nextMs = medium', r.nextMs === TIERS.medium);

  // ── 5. Hyper-V : inventaire mixte — 1 active + 1 arrêtée (windows) ──
  setPlatform('win32');
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"vm1","State":"Running","CPUUsage":12,"MemoryAssigned":2147483648,"Adapters":1},' +
      '{"Name":"vm-off","State":"Off","CPUUsage":0,"MemoryAssigned":0,"Adapters":0}]'
  };
  siState = { dockerInfo: null, dockerAll: [] };
  r = await vms.collect();
  t('Hyper-V : VM détectée (engine/nom/state minuscule)',
    r.ok && r.vms.length === 2 && r.vms[0].engine === 'Hyper-V' &&
    r.vms[0].name === 'vm1' && r.vms[0].state === 'running');
  t('Hyper-V : VM arrêtée toujours affichée (revue Fred 2026.12)',
    r.vms[1].name === 'vm-off' && r.vms[1].state === 'off');
  t('Hyper-V : 1 VM active → nextMs = medium', r.nextMs === TIERS.medium);

  // ── 5bis. Hyper-V : uniquement des VM arrêtées → slow, affichage conservé ──
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"vm1","State":"Off","CPUUsage":0,"MemoryAssigned":0,"Adapters":0},' +
      '{"Name":"vm2","State":"Saved","CPUUsage":0,"MemoryAssigned":0,"Adapters":0}]'
  };
  r = await vms.collect();
  t('Hyper-V : VMs arrêtées affichées (off + saved)',
    r.ok && r.vms.length === 2 && r.vms[0].state === 'off' && r.vms[1].state === 'saved');
  t('Hyper-V : VMs arrêtées seules → nextMs = slow — RÉGRESSION inventaire',
    r.nextMs === TIERS.slow);

  // ── 6. Tout inactif → slow ──
  setPlatform('linux');
  execMap = {};
  siState = { dockerInfo: null, dockerAll: [] };
  r = await vms.collect();
  t('inactif : vms vide, docker absent, nextMs = slow',
    r.ok && r.vms.length === 0 && r.docker.present === false && r.nextMs === TIERS.slow);

  // ── 7. Docker installé mais sans conteneur actif → slow ──
  // (tableau Fred : « Docker installé sans conteneur actif → Slow »)
  siState = {
    dockerInfo: { serverVersion: '24.0.7', containersRunning: 0, containers: 0 },
    dockerAll: []
  };
  r = await vms.collect();
  t('Docker installé sans conteneur actif : présent mais running 0',
    r.ok && r.docker.present === true && r.docker.running === 0 && r.docker.containers.length === 0);
  t('Docker installé sans conteneur actif → nextMs = slow', r.nextMs === TIERS.slow);

  // ── 8. Arrêt de la dernière VM → retour en slow (transition) ──
  // (tableau Fred : « Arrêt de la dernière VM → Retour en slow »)
  setPlatform('win32');
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"srv01","State":"Running","CPUUsage":8,"MemoryAssigned":1073741824,"Adapters":1}]'
  };
  siState = { dockerInfo: null, dockerAll: [] };
  r = await vms.collect();
  t('Transition : dernière VM active → medium',
    r.ok && r.vms.length === 1 && r.nextMs === TIERS.medium);
  // Arrêt de la dernière VM
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"srv01","State":"Off","CPUUsage":0,"MemoryAssigned":0,"Adapters":0}]'
  };
  r = await vms.collect();
  t('Arrêt de la dernière VM → retour en slow (VM toujours affichée)',
    r.nextMs === TIERS.slow && r.vms.length === 1 && r.vms[0].state === 'off');
  // Redémarrage → retour en medium
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"srv01","State":"Running","CPUUsage":8,"MemoryAssigned":1073741824,"Adapters":1}]'
  };
  r = await vms.collect();
  t('Redémarrage de la VM → retour en medium', r.nextMs === TIERS.medium);

  // ── 9. Contrat PowerShell : State forcé en chaîne (revue Fred 2026.12) ──
  // Get-VM | ConvertTo-Json peut sérialiser l'énumération VMState en
  // numérique ({"State":1}) selon les versions de PowerShell — les états
  // textuels ne couvriraient alors jamais la comparaison. La commande force
  // .ToString() : le contrat PowerShell → JavaScript est toujours textuel.
  setPlatform('win32');
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"srv01","State":"Running","CPUUsage":8,"MemoryAssigned":1073741824,"Adapters":1}]'
  };
  siState = { dockerInfo: null, dockerAll: [] };
  capturedCmds.length = 0;
  r = await vms.collect();
  const hvCmd = capturedCmds.find(c => c.startsWith('powershell -NoProfile -Command "Get-VM'));
  t('Contrat PowerShell : Get-VM force State en chaîne (propriété calculée .ToString())',
    !!hvCmd && hvCmd.includes('.ToString()') && hvCmd.includes("@{n='State'"));
  t('Contrat PowerShell : sélection nue Name,State, absente (pas de sérialisation numérique)',
    !!hvCmd && !hvCmd.includes('Name,State,'));
  t('Contrat PowerShell : propriété calculée Adapters conservée',
    !!hvCmd && hvCmd.includes("@{n='Adapters'"));
  // Fail-safe : même si un entier passait malgré le contrat, il ne déclenche
  // pas la cadence medium (état inconnu → inactif → slow).
  execMap = {
    'powershell -NoProfile -Command "Get-VM':
      '[{"Name":"srv01","State":3,"CPUUsage":8,"MemoryAssigned":1073741824,"Adapters":1}]'
  };
  r = await vms.collect();
  t('Fail-safe : état numérique (énumération non convertie) → slow, pas de medium',
    r.nextMs === TIERS.slow);

  // ── Restauration ──
  require('child_process').exec = realExec;
  fs.readFileSync = realRead;
  setPlatform(ORIG_PLATFORM);
  delete require.cache[siPath];
  fs.rmSync(fakeUserData, { recursive: true, force: true });

  console.log(`\n${pass}/${pass + fail} tests réussis`);
  process.exit(fail ? 1 : 0);
})();