'use strict';
// Pulsus — décision d'affichage de la barre système, par plateforme.
//
// tray.setTitle() est réservé à macOS (@platform darwin dans les déclarations
// de types Electron) : sous Windows et Linux c'est un no-op. Les métriques y
// passent donc par une icône PNG générée dynamiquement (rasterisée via canvas)
// + infobulle — jamais par setTitle().
//
// macOS, style « nombres » : texte natif à côté de l'icône (plus net qu'une
// image, suit la barre de menus sombre). Styles « graph »/« les deux » :
// icône PNG dynamique (des sparklines ne se rendent pas en texte).
//
// Retourne le mode de tray : 'title' (texte natif macOS) ou 'png' (icône
// dynamique — Windows, Linux, et macOS en styles graphiques).
function trayBarPlan(platform, style) {
  return platform === 'darwin' && style === 'num' ? 'title' : 'png';
}

module.exports = { trayBarPlan };