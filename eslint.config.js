'use strict';

// ESLint flat config — audit 2026.12 P3 : le script `lint` devient une
// véritable analyse statique (en plus du contrôle de version).
// Règles : recommended + globals Node (process main Electron, scripts de test).
// Le renderer/dashboard (HTML) n'est pas du JS linté ici — pas de bundler.

const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'release/**',
      'out/**',
      'coverage/**',
      // Données de test générées à l'exécution
      'test-tmp/**',
      '.tmp*/**'
    ]
  },

  js.configs.recommended,

  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        ...globals.node
      }
    },
    rules: {
      // Le code utilise des patterns Electron/CLI courants que recommended
      // signale à tort ou de façon trop bruyante :
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }], // `catch {}` intentionnels (meilleure effort)
      'no-control-regex': 'off' // regex de test (XSS, protocol parsing) avec deliberate control chars
    }
  },

  {
    // Renderer Electron + dashboard web : code navigateur (pas Node).
    files: ['src/web/**/*.js', 'src/renderer/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        pulsusI18n: 'readonly' // global du dashboard (src/web/i18n.js)
      }
    }
  }
];