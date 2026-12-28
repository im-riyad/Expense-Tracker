
'use strict';

/* ---------- shared application state ---------- */

import {
  state
} from './js/core.js';

/* ---------- storage ---------- */

import {
  migrateLegacyTransactions
} from './js/storage/migration.js';

import {
  initializeTransactionStore
} from './js/storage/transaction-store.js';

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
  if (
    'serviceWorker' in navigator
    && /^https?:$/.test(location.protocol)
  ) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .catch(error => {
        console.warn(
          'Service worker registration failed:',
          error
        );
      });
  }
}

/* ---------- module connections ---------- */

function configureModules() {
  configureAuth({
    resetForm,
    showTab
  });

  configureTransactionViews({
    renderHist,
    renderSet
  });

  configureHistory({
    sumHTML,
    startEdit
  });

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

    /*
     * Prepare local storage before initializing the UI.
     * The migration leaves legacy localStorage data intact.
     */

    await migrateLegacyTransactions();

    const storage = await initializeTransactionStore();

    /*
     * IndexedDB is now the source of truth.
     * state.items remains the in-memory UI cache.
     */

    state.items = storage.transactions;

    console.info('ExpenseTracker storage initialized:', {
      userId: storage.userId,
      transactions: storage.transactions.length,
      totalRecords: storage.totalRecords
    });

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
    console.error(
      'ExpenseTracker startup failed:',
      error
    );

    toast(
      'Could not initialize local storage. Your existing data has not been deleted.'
    );

    show('setup');
  }
}

boot();
