'use strict';
// Profils de cadence de collecte (audit perf 2026.12 — « Pulsus doit rester
// suffisamment discret pour ne pas modifier sensiblement les mesures »).
// Chaque profil mappe les trois tiers de collecteurs (fast/medium/slow) vers
// une fréquence en secondes. Module PUR (aucun require Electron ni
// systeminformation) : testable sans app, réutilisable tel quel.
const PROFILES = {
  economy:  { fast: 5,  medium: 30, slow: 120 },
  normal:   { fast: 2,  medium: 10, slow: 60 },
  realtime: { fast: 1,  medium: 5,  slow: 30 },
  battery:  { fast: 10, medium: 60, slow: 180 }
};
const DEFAULT_PROFILE = 'normal';
const CUSTOM = 'custom';
const MIN_SEC = 1;
const MAX_SEC = 3600;

function isValid(profile) {
  return profile === CUSTOM || !!PROFILES[profile];
}

function clampSec(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_SEC, Math.max(MIN_SEC, Math.round(n)));
}

// Résout le triplet { fast, medium, slow } en secondes pour un profil.
// 'custom' lit customIntervals (chaque valeur bornée 1–3600 s, repli sur la
// valeur du tier 'normal' si absente ou invalide) ; profil inconnu → 'normal'.
function resolve(profile, custom) {
  const base = PROFILES[profile] || PROFILES[DEFAULT_PROFILE];
  if (profile !== CUSTOM) return { ...base };
  const c = (custom && typeof custom === 'object') ? custom : {};
  return {
    fast: clampSec(c.fast, base.fast),
    medium: clampSec(c.medium, base.medium),
    slow: clampSec(c.slow, base.slow)
  };
}

module.exports = { PROFILES, DEFAULT_PROFILE, CUSTOM, MIN_SEC, MAX_SEC, isValid, resolve };