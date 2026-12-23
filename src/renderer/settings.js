'use strict';
// Fenêtre de paramètres Pulsus (refonte — FR, cartes, toggles).

const MODULE_LABELS = {
  cpu: 'CPU', memory: 'Mémoire', disks: 'Disques', battery: 'Batterie',
  network: 'Réseau', connectivity: 'Périphériques (BT/USB)', sensors: 'Sondes',
  gpu: 'GPU', llm: 'LLM (serveurs locaux)', vms: 'Virtualisation / Docker'
};

let config = null;
let lastSlavesSig = '';
let currentMode = 'standalone'; // source de vérité du mode (jamais le texte du badge)
const $ = sel => document.querySelector(sel);

// Échappement HTML — toute valeur venant d'un esclave (nom, hôte, plateforme)
// est non fiable : un esclave compromis ne doit pas pouvoir injecter du HTML
// dans la fenêtre de paramètres du master (audit 2026.12 — XSS stocké).
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function load() {
  config = await window.pulsus.getConfig();
  updateModeUI(config.mode);
  renderModules();
  refreshSlaves();
  $('#port').value = config.port;
  $('#bindAddress').value = config.bindAddress || '127.0.0.1';
  $('#authToken').value = config.authToken || '';
  $('#masterToken').value = config.masterToken || '';
  $('#webAccess').checked = !!config.webAccess;
  $('#autoApproveSlaves').checked = !!config.autoApproveSlaves;
  $('#masterIp').value = config.masterIp || '';
  $('#logLevel').value = config.logLevel || 'debug';
  $('#perfProfile').value = config.perfProfile || 'normal';
  const ci = config.customIntervals || { fast: 2, medium: 10, slow: 60 };
  $('#customFast').value = ci.fast;
  $('#customMedium').value = ci.medium;
  $('#customSlow').value = ci.slow;
  updateCustomIntervalsUI();
  $('#accent').value = config.accent || '#4fc3f7';
  $('#chartMode').value = config.chartMode || 'instant';
  $('#historyEnabled').checked = config.historyEnabled !== false;
  $('#historyMinutes').value = String(config.historyMinutes || 30);
  const bar = config.barMode || {};
  $('#barEnabled').checked = !!bar.enabled;
  const bm = Array.isArray(bar.metrics) && bar.metrics.length ? bar.metrics : ['cpu'];
  document.querySelectorAll('input[data-barmetric]').forEach(cb => { cb.checked = bm.includes(cb.dataset.barmetric); });
  $('#barStyle').value = bar.style || 'num';
  $('#autoStart').checked = !!config.autoStart;
  $('#syncMode').value = config.syncMode || 'push';
  $('#language').value = config.language || 'auto';
  if (config.portable) $('#portable-hint').style.display = 'block';
  $('#checkUpdates').checked = config.checkUpdates !== false;
  $('#autoUpdate').checked = !!config.autoUpdate;
  $('#wanEnabled').checked = config.wanEnabled !== false;
  $('#currentVersion').textContent = config.version || '—';
  // i18n : langue + étiquettes
  pulsusI18n.setLang(config.language || 'auto');
  pulsusI18n.apply(document);
  applyTheme(config);
  renderUpdateResult(await window.pulsus.getUpdate());
}

// --- mises à jour -------------------------------------------------------------
function renderUpdateResult(u) {
  const box = $('#update-result');
  $('#btnUpdateNow').style.display = 'none';
  $('#btnShowDiff').style.display = 'none';
  if (!u) { box.textContent = ''; return; }
  if (u.available) {
    // u.latest vient de GitHub (nom de tag) — échappé avant injection HTML
    box.innerHTML = pulsusI18n.t('update.available').replace('{latest}', esc(u.latest))
      + ' <button id="btnSeeRelease" class="mini">' + pulsusI18n.t('btn.seeRelease') + '</button>';
    const btn = $('#btnSeeRelease');
    if (btn) btn.addEventListener('click', () => window.pulsus.openUpdate(u.url));
    // Mettre à jour maintenant : télécharge l'artefact adapté à la plateforme
    $('#btnUpdateNow').style.display = '';
    $('#btnShowDiff').style.display = u.releases && u.releases.length ? '' : 'none';
  } else if (u.latest) {
    box.textContent = pulsusI18n.t('update.upToDate');
    $('#btnShowDiff').style.display = u.releases && u.releases.length ? '' : 'none';
  } else {
    box.textContent = pulsusI18n.t('update.unavailable');
  }
}
$('#btnUpdateNow').addEventListener('click', async () => {
  const u = await window.pulsus.getUpdate();
  if (u && u.releases && u.releases.length) window.pulsus.downloadUpdate(u.releases[0]);
});
$('#btnShowDiff').addEventListener('click', () => window.pulsus.showDiff());

$('#btnCheckUpdates').addEventListener('click', async () => {
  const box = $('#update-result');
  box.textContent = pulsusI18n.t('update.checking');
  renderUpdateResult(await window.pulsus.checkUpdate());
});

// --- jeton d'accès web : afficher / copier / régénérer -----------------------
$('#btnTokenShow').addEventListener('click', () => {
  const input = $('#authToken');
  input.type = input.type === 'password' ? 'text' : 'password';
});
$('#btnTokenCopy').addEventListener('click', async () => {
  const v = $('#authToken').value;
  if (!v) return;
  try {
    await navigator.clipboard.writeText(v);
    $('#btnTokenCopy').textContent = '✓';
    setTimeout(() => { $('#btnTokenCopy').textContent = pulsusI18n.t('btn.copy'); }, 1500);
  } catch { /* presse-papiers indisponible */ }
});
$('#btnTokenRegen').addEventListener('click', async () => {
  $('#authToken').value = await window.pulsus.authRegenerate();
});

// Changement de langue → application en direct (sans attendre Enregistrer)
$('#language').addEventListener('change', () => {
  pulsusI18n.setLang($('#language').value);
  pulsusI18n.apply(document);
  $('#mode-badge').textContent = pulsusI18n.t('mode.' + currentMode);
  renderModules();
});

// --- thème : aperçu en direct, persisté au clic sur Enregistrer --------------
function applyTheme(cfg) {
  document.body.dataset.theme = cfg.theme || 'dark';
  document.body.classList.toggle('compact', cfg.theme === 'compact');
  document.body.style.setProperty('--accent', cfg.accent || '#4fc3f7');
  document.querySelectorAll('.theme').forEach(el => {
    el.classList.toggle('active', el.dataset.theme === (cfg.theme || 'dark'));
  });
  $('#accent').value = cfg.accent || '#4fc3f7';
}

function updateModeUI(mode) {
  currentMode = mode;
  $('#mode-badge').textContent = pulsusI18n.t('mode.' + mode);
  $('#mode-badge').className = 'badge ' + mode;
  document.querySelectorAll('.mode').forEach(el => {
    el.classList.toggle('active', el.dataset.mode === mode);
  });
  $('#master-card').style.display = mode === 'master' ? 'block' : 'none';
  $('#slave-card').style.display = mode === 'slave' ? 'block' : 'none';
}

// Carte Performance : les intervalles personnalisés ne sont éditables que
// pour le profil 'custom' (les profils prédéfinis ont leurs propres cadences).
function updateCustomIntervalsUI() {
  $('#custom-intervals').style.display = $('#perfProfile').value === 'custom' ? 'block' : 'none';
}
$('#perfProfile').addEventListener('change', updateCustomIntervalsUI);

function renderModules() {
  const box = $('#modules');
  box.innerHTML = '';
  for (const [key, label] of Object.entries(MODULE_LABELS)) {
    const div = document.createElement('div');
    div.className = 'mod';
    div.innerHTML = `<span>${label}</span>
      <span class="switch"><input type="checkbox" data-module="${key}" ${config.modules[key] ? 'checked' : ''} /><span class="sl"></span></span>`;
    box.appendChild(div);
  }
}

async function refreshSlaves() {
  const box = $('#slaves');
  if (currentMode !== 'master') {
    box.innerHTML = '<div class="hint">Visible uniquement en mode maître.</div>';
    return;
  }
  const list = await window.pulsus.listSlaves();
  const sig = JSON.stringify(list.map(s => [s.id, s.status, s.connected, s.ip]));
  if (sig === lastSlavesSig) return; // rien de changé → on ne réécrit pas le DOM
  lastSlavesSig = sig;
  if (!list.length) {
    box.innerHTML = '<div class="hint">Aucun esclave pour le moment — démarrez Pulsus en mode esclave sur une autre machine.<br>Astuce : si rien n\'apparaît, autorisez les ports <b>8597 TCP</b> et <b>8598 UDP</b> dans le pare-feu Windows du maître.</div>';
    return;
  }
  box.innerHTML = '';
  for (const s of list) {
    const div = document.createElement('div');
    div.className = 'slave';
    div.innerHTML = `
      <div>
        <div class="name">${esc(s.name)}</div>
        <div class="meta">${esc(s.hostname)} · ${esc(s.platform)} · ${esc(s.ip)}${s.connected ? ' · en ligne' : ' · hors ligne'}</div>
      </div>
      <span class="st ${esc(s.status)}">${s.status === 'approved' ? 'validé' : s.status === 'pending' ? 'en attente' : 'refusé'}</span>
      <div class="actions">
        ${s.status !== 'approved' ? `<button class="mini" data-act="approve" data-id="${esc(s.id)}">Valider</button>` : ''}
        ${s.status !== 'rejected' ? `<button class="mini" data-act="reject" data-id="${esc(s.id)}">Refuser</button>` : ''}
        <button class="mini" data-act="remove" data-id="${esc(s.id)}">Suppr.</button>
      </div>`;
    div.querySelectorAll('button[data-act]').forEach(btn => {
      btn.addEventListener('click', async () => {
        await window.pulsus.setSlave(btn.dataset.id, btn.dataset.act);
        refreshSlaves();
      });
    });
    box.appendChild(div);
  }
}

document.querySelectorAll('.mode').forEach(el => {
  el.addEventListener('click', () => updateModeUI(el.dataset.mode));
});
// Aperçu thème/accent en direct (sans sauvegarder)
document.querySelectorAll('.theme').forEach(el => {
  el.addEventListener('click', () => applyTheme({ ...config, theme: el.dataset.theme }));
});
$('#accent').addEventListener('input', e => applyTheme({ ...config, accent: e.target.value }));
$('#win-close').addEventListener('click', () => window.close());
$('#close').addEventListener('click', () => window.close());
$('#save').addEventListener('click', async () => {
  const status = $('#status');
  try {
    const modules = {};
    document.querySelectorAll('input[data-module]').forEach(cb => { modules[cb.dataset.module] = cb.checked; });
    const barMetrics = [];
    document.querySelectorAll('input[data-barmetric]:checked').forEach(cb => barMetrics.push(cb.dataset.barmetric));
    config = await window.pulsus.setConfig({
      mode: (document.querySelector('.mode.active') || {}).dataset?.mode || currentMode,
      webAccess: $('#webAccess').checked,
      autoApproveSlaves: $('#autoApproveSlaves').checked,
      port: parseInt($('#port').value, 10) || 8597,
      bindAddress: $('#bindAddress').value === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
      masterIp: $('#masterIp').value.trim(),
      masterToken: $('#masterToken').value.trim(),
      theme: document.body.dataset.theme || 'dark',
      accent: $('#accent').value,
      logLevel: $('#logLevel').value,
      perfProfile: $('#perfProfile').value,
      customIntervals: {
        fast: parseInt($('#customFast').value, 10),
        medium: parseInt($('#customMedium').value, 10),
        slow: parseInt($('#customSlow').value, 10)
      },
      chartMode: $('#chartMode').value,
      historyEnabled: $('#historyEnabled').checked,
      historyMinutes: parseInt($('#historyMinutes').value, 10) || 30,
      barMode: { enabled: $('#barEnabled').checked, metrics: barMetrics.length ? barMetrics : ['cpu'], style: $('#barStyle').value },
      autoStart: $('#autoStart').checked,
      syncMode: $('#syncMode').value,
      language: $('#language').value,
      checkUpdates: $('#checkUpdates').checked,
      autoUpdate: $('#autoUpdate').checked,
      wanEnabled: $('#wanEnabled').checked,
      modules
    });
    status.className = 'status ok';
    status.textContent = pulsusI18n.t('status.saved');
    $('#mode-badge').textContent = pulsusI18n.t('mode.' + currentMode);
    refreshSlaves();
  } catch (e) {
    status.className = 'status err';
    status.textContent = 'Erreur : ' + e.message;
  }
});

load();
// Rafraîchissement automatique de la liste des esclaves (le master peut les voir arriver en direct)
setInterval(() => { if (document.visibilityState === 'visible') refreshSlaves(); }, 3000);
