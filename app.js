
'use strict';

/* ---------- shared application state ---------- */

import {
  state
} from './js/core.js';

/* ---------- storage ---------- */

import {
  migrateLegacyTransactions
} from './js/storage/migration.js';

import { initializeTransactionStore } from './js/storage/transaction-store.js?v=automatic-archive-1';

import { bioSupported } from './js/crypto.js';
import { initializeMonitoring, recordMonitoringEvent, recordProductAnalytics } from './js/monitoring.js';

/* ---------- UI ---------- */

import {
  toast
} from './js/ui.js';

/* ---------- authentication ---------- */

import {
  configureAuth,
  setupAuth,
  setupAutoLock,
  initializeAccount
} from './js/auth.js';

import {
  setupPinRecovery
} from './js/pin-recovery.js';

import { setupPasswordVisibility } from './js/password-visibility.js';

/* ---------- transactions ---------- */

import {
  setupTransactions,
  configureTransactionViews,
  renderForm,
  resetForm,
  showTab,
  sumHTML,
  startEdit,
  startRepayment,
  resolveSyncConflict,
  getCashflowEventsForDate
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
} from './js/settings.js?v=49';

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
        void recordMonitoringEvent('service_worker_failure', error);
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
    startEdit,
    startRepayment,
    onResolveConflict: resolveSyncConflict,
    getCashflowEvents: getCashflowEventsForDate
  });

  configureSettings({
    onExportJSON: exportJSON,
    onExportCSV: exportCSV,
    onImport: openImport,
    onWipe: wipeData
  });
}

/* ---------- account data refresh ---------- */

document.addEventListener('expense-sync-conflict', event => {
  const count = Number(event.detail?.count) || 1;
  toast(`${count} transaction ${count === 1 ? 'has' : 'have'} a sync conflict. Review it in History.`);

  const cloudUserId = state.auth?.cloudUserId;
  if (!state.unlocked || !cloudUserId) return;

  void initializeTransactionStore(cloudUserId)
    .then(storage => {
      if (!state.unlocked || state.auth?.cloudUserId !== cloudUserId) return;
      state.items = storage.transactions;
      document.dispatchEvent(new CustomEvent('expense-data-changed'));
    })
    .catch(error => {
      console.warn('Could not refresh transaction conflict details:', error);
    });
});

document.addEventListener('expense-data-changed', () => {
  /*
   * Never render financial data while the application
   * is locked.
   */

  if (!state.unlocked) return;

  renderForm();
  renderHist();
  renderSet();
});

/* ---------- application startup ---------- */

async function boot() {
  /*
   * Every browser session starts locked.
   * Financial transaction data is not loaded here.
   */

  state.unlocked = false;
  state.encryptionKey = null;
  state.items = [];

  try {
    /* ---------- initialize PWA ---------- */

    setupPWA();

    /* ---------- initialize local storage ---------- */

    /*
     * This migration prepares legacy localStorage
     * records in IndexedDB. It does not unlock or
     * decrypt the transaction store.
     */

    await migrateLegacyTransactions();

    console.info(
      'ExpenseTracker local storage migration completed.'
    );

    /* ---------- detect device biometric capability ---------- */

    state.bioAvail = await bioSupported();

    /* ---------- configure application modules ---------- */

    configureModules();

    setupTransactions();
    setupHistory();
    setupSettings();
    setupBackup();

    /* ---------- configure authentication ---------- */

    setupAuth();
    setupPinRecovery();
    setupPasswordVisibility();
    setupAutoLock();

    /* ---------- authenticate account ---------- */

    /*
     * initializeAccount checks the existing local
     * account and Supabase verification state.
     *
     * The transaction store is loaded later, only
     * after successful PIN verification.
     */

    await initializeAccount();
    initializeMonitoring();
    void recordProductAnalytics('app_session');

    console.info(
      'ExpenseTracker authentication initialization completed.'
    );

  } catch (error) {
    console.error(
      'ExpenseTracker startup failed:',
      error
    );

    state.unlocked = false;
    state.encryptionKey = null;
    state.items = [];

    toast(
      'Could not initialize ExpenseTracker. Your existing data has not been deleted.'
    );
  }
}

/* ---------- start application ---------- */

boot();
