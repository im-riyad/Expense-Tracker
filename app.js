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
  /*
   * The manifest, favicon and Apple touch icon are now static files
   * referenced by index.html. Only register the service worker here.
   */

  if (
    'serviceWorker' in navigator
    && /^https?:$/.test(location.protocol)
  ) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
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
    console.error('ExpenseTracker startup failed:', error);

    toast('Could not start the app. Check the browser console.');

    show('setup');
  }
}

boot();
