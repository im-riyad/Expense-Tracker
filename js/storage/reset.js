
'use strict';

import { K } from '../core.js';
import {
  STORES,
  openDatabase,
  transactionDone
} from './database.js';

let resetInProgress = false;

/**
 * Permanently resets local ExpenseTracker account data.
 *
 * Clears every application IndexedDB store while preserving
 * the database schema and removes known legacy localStorage keys.
 */
export async function resetApplicationData() {
  if (resetInProgress) {
    throw new Error('A reset operation is already in progress.');
  }

  resetInProgress = true;

  try {
    const db = await openDatabase();
    const storeNames = Object.values(STORES);

    // Verify every configured store exists before starting.
    for (const storeName of storeNames) {
      if (!db.objectStoreNames.contains(storeName)) {
        throw new Error(
          `Required database store is missing: ${storeName}`
        );
      }
    }

    // Clear all application stores in one atomic transaction.
    const transaction = db.transaction(
      storeNames,
      'readwrite'
    );

    const completion = transactionDone(transaction);

    for (const storeName of storeNames) {
      transaction.objectStore(storeName).clear();
    }

    await completion;

    // Remove all known ExpenseTracker state, including pending setup markers.
    for (const key of [
      ...Object.values(K),
      'xt_pending_setup',
      'xt_force_registration'
    ]) {
      localStorage.removeItem(key);
    }

    // Reload only after cleanup succeeds.
    window.location.reload();

  } catch (error) {
    console.error('Application reset failed:', error);

    resetInProgress = false;

    throw new Error(
      'Could not completely reset application data. Please try again.'
    );
  }
}
