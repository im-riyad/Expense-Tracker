'use strict';

/* ---------- shared application state ---------- */

import {
  state
} from './js/core.js';

/* ---------- UI ---------- */

import {
  toast,
  show
} from './js/ui.js';

/* ---------- authentication ---------- */

import {
  configureAuth,
  setupAuth,
  setupAutoLock,
  initializeAccount
} from './js/auth.js';

import {
  bioSupported
} from './js/crypto.js';

/* ---------- transactions ---------- */

import {
  setupTransactions,
  configureTransactionViews,
  renderForm,
  resetForm,
  showTab,
  sumHTML,
  startEdit
} from './js/transactions.js';

/* ---------- history ---------- */

import {
  setupHistory,
  configureHistory,
  renderHist
} from './js/history.js';

/* ---------- settings ---------- */

import {
  setupSettings,
  configureSettings,
  renderSet
} from './js/settings.js';

/* ---------- backup ---------- */

import {
  setupBackup,
  exportJSON,
  exportCSV,
  openImport,
  wipeData
} from './js/backup.js';

/* ---------- PWA setup ---------- */

function setupPWA() {
  const icon = size => {
    const canvas = document.createElement('canvas');

    canvas.width = canvas.height = size;

    const context = canvas.getContext('2d');
    const gradient = context.createLinearGradient(
      0, 0, size, size
    );

    gradient.addColorStop(0, '#4facfe');
    gradient.addColorStop(1, '#0a5cff');

    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);

    context.fillStyle = '#fff';
    context.font = `700 ${size * 0.62}px -apple-system,Helvetica,sans-serif`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText('৳', size / 2, size * 0.54);

    return canvas.toDataURL('image/png');
  };

  /* Apple home-screen icon */

  const appleIcon = document.createElement('link');

  appleIcon.rel = 'apple-touch-icon';
  appleIcon.href = icon(180);

  document.head.appendChild(appleIcon);

  /* Dynamic web app manifest */

  try {
    const manifest = {
      name: 'Expense Tracker',
      short_name: 'Expense',
      display: 'standalone',
      background_color: '#f2f2f7',
      theme_color: '#0a84ff',
      start_url: location.href.split('#')[0],
      icons: [
        {
          src: icon(192),
          sizes: '192x192',
          type: 'image/png'
        },
        {
          src: icon(512),
          sizes: '512x512',
          type: 'image/png'
        }
      ]
    };

    const link = document.createElement('link');

    link.rel = 'manifest';
    link.href = URL.createObjectURL(
      new Blob(
        [JSON.stringify(manifest)],
        { type: 'application/manifest+json' }
      )
    );

    document.head.appendChild(link);
  } catch (error) {
    console.warn('Manifest setup failed:', error);
  }

  /* Service worker */

  if (
    'serviceWorker' in navigator
    && /^https?:$/.test(location.protocol)
  ) {
    navigator.serviceWorker
      .register('sw.js')
      .catch(error => {
        console.warn('Service worker registration failed:', error);
      });
  }
}

/* ---------- module connections ---------- */

function configureModules() {
  /* Restore saved form preferences */

  state.form.type = state.prefs.type;
  state.form.cat = state.prefs.cat;
  state.form.method = state.prefs.method;

  /* Authentication needs transaction form controls */

  configureAuth({
    resetForm,
    showTab
  });

  /* Transactions need history and settings renderers */

  configureTransactionViews({
    renderHist,
    renderSet
  });

  /* History needs transaction summaries and editing */

  configureHistory({
    sumHTML,
    startEdit
  });

  /* Settings need backup and account actions */

  configureSettings({
    onExportJSON: exportJSON,
    onExportCSV: exportCSV,
    onImport: openImport,
    onWipe: wipeData
  });
}

/* ---------- account data refresh ---------- */

document.addEventListener('expense-data-changed', () => {
  renderForm();
  renderHist();
  renderSet();
});

/* ---------- application startup ---------- */

async function boot() {
  try {
    setupPWA();

    configureModules();

    /* Initialize module event listeners */

    setupTransactions();
    setupHistory();
    setupSettings();
    setupBackup();
    setupAuth();
    setupAutoLock();

    /* Detect biometric availability */

    state.bioAvail = await bioSupported();

    const biometricRow = document.querySelector('#suBioRow');
    const biometricCheckbox = document.querySelector('#suBio');

    biometricRow.hidden = !state.bioAvail;

    if (state.bioAvail) {
      biometricCheckbox.checked = true;
    }

    /* Initialize account and select the correct screen */

    initializeAccount();

  } catch (error) {
    console.error('Expense Tracker startup failed:', error);

    toast('Could not start the app. Check the browser console.');

    show('setup');
  }
}

boot();
