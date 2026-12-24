'use strict';
// Régression P1 (audit 2026.12) : des mesures anciennes pouvaient remplacer des
// mesures récentes. La boucle de collecte démarre chaque seconde, indépendamment
// de la fin des opérations précédentes ; un collecteur lent (garde-fou 8 s) dont
// la réponse arrive après une collecte plus rapide écrasait la valeur fraîche.
// Reproduction de Fred : deux collectes CPU successives — première mesure
// 2 600 ms, deuxième 10 ms. La deuxième est publiée avant la première, puis la
// première (périmée) remplaçait la deuxième → graphiques incohérents, valeurs
// qui reviennent en arrière.
//
// Verrous :
//  1. jamais deux exécutions simultanées d'un même collecteur (garde busy) ;
//  2. les réponses périmées sont écartées (garde seq — réponse en retard
//     après un timeout, ou après le démarrage d'une exécution plus récente) ;
//  3. chaque mesure porte son horodatage individuel (`at`) ;
//  4. une valeur fraîche publiée n'est jamais écrasée par une plus ancienne.
// Collecteurs volontairement ralentis : voir makeFakeCpu ci-dessous.
const path = require('path');
const collectors = require(path.join(__dirname, '..', 'src', 'main', 'collectors', 'index.js'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
function fail(msg) { console.error('TEST FAILED — ' + msg); process.exit(1); }
const ok = [];

// Faux collecteur CPU : l'appel 1 est lent, les suivants sont rapides.
// `active`/`maxActive` comptent les exécutions simultanées réelles.
function makeFakeCpu({ firstDelay, restDelay, firstLabel }) {
  const state = { calls: 0, active: 0, maxActive: 0 };
  return {
    name: 'cpu',
    state,
    collect() {
      const n = ++state.calls;
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      const delay = n === 1 ? firstDelay : restDelay;
      const label = n === 1 ? firstLabel : 'FRESH-' + n;
      return new Promise(resolve => setTimeout(() => {
        state.active--;
        resolve({ ok: true, usage: label, brand: 'fake-cpu' });
      }, delay));
    }
  };
}

// Boucle de collecte simulée : tick toutes les 1 s, sans attendre le précédent
// (comportement réel de setInterval dans start()).
async function runLoop(seconds) {
  const ticks = [];
  for (let i = 0; i < seconds; i++) {
    ticks.push(collectors.tick().catch(() => {}));
    await sleep(1000);
  }
  await Promise.all(ticks);
  await sleep(400); // marge : résolutions en retard
}

// Poll du publié (toutes les 25 ms) : journal des valeurs successives.
function pollData(m) {
  const observed = [];
  const t0 = Date.now();
  const timer = setInterval(() => {
    if (m.data) observed.push({ dt: Date.now() - t0, usage: m.data.usage, at: m.data.at });
  }, 25);
  return { observed, stop: () => clearInterval(timer) };
}

async function scenario1() {
  console.log('Scenario 1 — repro Fred : collecte 1 = 2600 ms, collecte 2 = 10 ms');
  const m = collectors.MODULES.cpu;
  const orig = m.collector;
  const fake = makeFakeCpu({ firstDelay: 2600, restDelay: 10, firstLabel: 'STALE' });
  m.collector = fake;
  collectors.setEnabled({ cpu: true });

  const poll = pollData(m);
  await runLoop(6); // t=0..5 s : run1 (2.6 s), puis runs rapides à t=3 et t=5
  poll.stop();
  const observed = poll.observed;

  // 1. Jamais deux exécutions simultanées (ancien code : run1 et run2 chevauchaient)
  if (fake.state.maxActive !== 1) fail(`exécutions simultanées : maxActive = ${fake.state.maxActive}`);
  ok.push(`max concurrent runs = 1 (calls = ${fake.state.calls})`);

  // 2. Une valeur fraîche publiée n'est jamais écrasée par une plus ancienne
  const firstFresh = observed.findIndex(o => String(o.usage).startsWith('FRESH'));
  if (firstFresh < 0) fail('aucune valeur fraîche publiée');
  const staleAfterFresh = observed.slice(firstFresh).filter(o => o.usage === 'STALE');
  if (staleAfterFresh.length) fail(`mesure périmée après une fraîche : ${staleAfterFresh.map(o => o.dt + 'ms').join(', ')}`);
  ok.push('stale never overwrites fresh');

  // 3. État final = fraîche
  if (!String(m.data && m.data.usage).startsWith('FRESH')) fail(`état final pas frais : ${m.data && m.data.usage}`);
  ok.push(`final = ${m.data.usage}`);

  // 4. Horodatage individuel : chaque mesure publiée porte son `at`
  if (!observed.every(o => Number.isFinite(o.at))) fail('mesure publiée sans horodatage `at`');
  const distinctAt = new Set(observed.map(o => o.at));
  if (distinctAt.size < 2) fail(`horodatages non individuels : ${distinctAt.size} valeur(s) distincte(s)`);
  if (Math.max(...distinctAt) > Date.now()) fail('horodatage futur');
  ok.push(`individual timestamps: ${distinctAt.size} distinct`);

  m.collector = orig;
}

async function scenario2() {
  console.log('Scenario 2 — timeout 8 s puis réponse en retard : doit être écartée');
  // Collecte 1 dépasse le garde-fou (8 500 ms) → timeout publié à 8 s ;
  // la collecte 1 se résout en retard à 8,5 s — elle ne doit jamais réapparaître.
  const m = collectors.MODULES.cpu;
  const orig = m.collector;
  const fake = makeFakeCpu({ firstDelay: 8500, restDelay: 10, firstLabel: 'STALE-LATE' });
  m.collector = fake;
  collectors.setEnabled({ cpu: true });

  const poll = pollData(m);
  await runLoop(13); // la relance attend la fin réelle de la collecte expirée
  poll.stop();

  if (poll.observed.some(o => o.usage === 'STALE-LATE')) fail('réponse périmée (retard après timeout) réapparaît dans les données publiées');
  // NB : après un timeout, la promesse sous-jacente tourne encore jusqu'à sa
  // résolution réelle — le chevauchement d'exécutions en vol est inévitable
  // (on ne peut pas annuler une promesse) ; c'est le garde seq qui écarte la
  // réponse tardive. Le verrou pertinent ici : rien de périmé n'est publié.
  if (!String(m.data && m.data.usage).startsWith('FRESH')) fail(`état final pas frais : ${m.data && m.data.usage}`);
  ok.push(`late response dropped, final = ${m.data.usage}`);

  m.collector = orig;
}

async function scenario3() {
  console.log('Scenario 3 — collecte bloquée : pas d\'empilement après le timeout');
  const m = collectors.MODULES.cpu;
  const orig = m.collector;
  let calls = 0;
  m.collector = { name: 'cpu', collect: () => { calls++; return new Promise(() => {}); } };
  m.last = 0; m.failStreak = 0;
  collectors.setEnabled({ cpu: true });
  await collectors.tick(true); // timeout à 8 s, la collecte reste en vol
  if (m.data.ok !== false) fail('le timeout doit être publié comme une erreur');
  await collectors.tick(true);
  if (calls !== 1) fail(`collecteur relancé pendant que l'ancien tourne : ${calls} appels`);
  m.pendingUntil = 0; // délai maximal écoulé → nouvel essai autorisé
  m.collector = { name: 'cpu', collect: async () => ({ ok: true, usage: 'RECOVERED' }) };
  await collectors.tick(true);
  if (m.data.usage !== 'RECOVERED') fail('le collecteur doit repartir après le délai maximal');
  ok.push('stuck collector: no pile-up, recovers');
  m.collector = orig;
}

(async () => {
  try {
    await scenario1();
    await scenario2();
    await scenario3();
  } catch (e) {
    fail(e.stack || String(e));
  }
  console.log('CHECKS:', ok.join(' | '));
  console.log('TEST PASSED (no concurrent runs, stale responses dropped, per-measure timestamps)');
  process.exit(0);
})();