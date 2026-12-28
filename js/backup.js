
'use strict';

import {
  $,
  CATS,
  INCOME_CATS,
  METHODS,
  state,
  today,
  savePrefs
} from './core.js';

import {
  toast,
  ask,
  CANCEL
} from './ui.js';

import {
  STORES,
  openDatabase,
  transactionDone
} from './storage/database.js';

import {
  getLocalUserId,
  initializeTransactionStore
} from './storage/transaction-store.js';

import {
  getAllByIndex
} from './storage/repositories.js';

import {
  resetApplicationData
} from './storage/reset.js';

/* ---------- backup status ---------- */

function markBackup() {
  state.prefs.lastBackup = Date.now();

  if (savePrefs()) {
    document.dispatchEvent(
      new CustomEvent('expense-data-changed')
    );
  }
}

/* ---------- direct file download ---------- */

async function out(blob, filename) {
  try {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');

    link.href = url;
    link.download = filename;
    link.style.display = 'none';

    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(url), 10000);

    markBackup();
    toast('Backup downloaded');

  } catch (error) {
    console.error('Backup export failed:', error);
    toast('Could not export backup');
  }
}

/* ---------- load database transactions ---------- */

async function loadAllTransactions() {
  const userId = await getLocalUserId();

  const records = await getAllByIndex(
    STORES.TRANSACTIONS,
    'userId',
    userId
  );

  return records.sort((a, b) =>
    (a.date || '').localeCompare(b.date || '')
    || (a.ts || 0) - (b.ts || 0)
  );
}

/* ---------- JSON export ---------- */

/*
 * JSON is the complete recovery format.
 * It includes deleted records and their metadata.
 */

export async function exportJSON() {
  try {
    const transactions = await loadAllTransactions();

    const backup = {
      app: 'ExpenseTracker',
      formatVersion: 2,
      exportedAt: new Date().toISOString(),

      account: {
        email: state.auth?.email || ''
      },

      transactionCount: transactions.length,

      activeTransactionCount: transactions.filter(
        item => item.deletedAt == null
      ).length,

      transactions: transactions.map(item => ({
        id: item.id,
        ts: item.ts,
        amount: item.amount,
        type: item.type,
        cat: item.cat,
        method: item.method,
        note: item.note,
        date: item.date,

        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        deletedAt: item.deletedAt,
        revision: item.revision
      }))
    };

    const blob = new Blob(
      [JSON.stringify(backup, null, 2)],
      { type: 'application/json;charset=utf-8' }
    );

    await out(
      blob,
      `ExpenseTracker-backup-${today()}.json`
    );

  } catch (error) {
    console.error('JSON backup failed:', error);
    toast('Could not create JSON backup');
  }
}

/* ---------- CSV export ---------- */

function csvCell(value) {
  const text = String(value ?? '');

  return '"' + text.replace(/"/g, '""') + '"';
}

export async function exportCSV() {
  try {
    const transactions = await loadAllTransactions();

    const activeTransactions = transactions.filter(
      item => item.deletedAt == null
    );

    const rows = [
      [
        'id',
        'date',
        'type',
        'amount',
        'category',
        'method',
        'note',
        'created'
      ],

      ...activeTransactions.map(item => [
        item.id,
        item.date,
        item.type,
        item.amount,
        item.cat,
        item.method,
        item.note,
        item.ts
      ])
    ];

    const csv = '\uFEFF' + rows
      .map(row => row.map(csvCell).join(','))
      .join('\r\n');

    const blob = new Blob(
      [csv],
      { type: 'text/csv;charset=utf-8' }
    );

    await out(
      blob,
      `ExpenseTracker-${today()}.csv`
    );

  } catch (error) {
    console.error('CSV export failed:', error);
    toast('Could not export CSV');
  }
}

/* ---------- CSV parser ---------- */

function parseCSV(text) {
  text = text.replace(/^\uFEFF/, '');

  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];

    if (quoted) {
      if (char === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }

      continue;
    }

    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);

      row = [];
      cell = '';
    } else if (char !== '\r') {
      cell += char;
    }
  }

  row.push(cell);

  if (row.some(value => value !== '')) {
    rows.push(row);
  }

  if (!rows.length) return [];

  const headers = rows.shift().map(
    value => value.trim()
  );

  return rows
    .filter(values => values.some(value => value !== ''))
    .map(values => {
      const item = {};

      headers.forEach((header, index) => {
        item[header] = values[index] ?? '';
      });

      return item;
    });
}

/* ---------- duplicate detection ---------- */

function transactionKey(item) {
  return JSON.stringify([
    item.date,
    item.type,
    Number(item.amount),
    item.cat,
    item.method,
    item.note
  ]);
}

function stableId(item) {
  const value = transactionKey(item);

  let hash = 2166136261;

  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return 'csv-' + (hash >>> 0).toString(36);
}

/* ---------- date validation ---------- */

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split('-').map(Number);

  const parsed = new Date(year, month - 1, day);

  return (
    parsed.getFullYear() === year
    && parsed.getMonth() === month - 1
    && parsed.getDate() === day
  );
}

/* ---------- import normalization ---------- */

function normalize(items, userId) {
  if (!Array.isArray(items)) {
    throw new Error('Invalid transaction list');
  }

  const expenseCategories = CATS.map(item => item[0]);
  const incomeCategories = INCOME_CATS.map(item => item[0]);
  const methods = METHODS.map(item => item[0]);

  const importedIds = new Set();

  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid transaction record');
    }

    const amount = Number(item.amount);
    const date = String(item.date || '');

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Backup contains an invalid amount');
    }

    if (!validDate(date)) {
      throw new Error('Backup contains an invalid date');
    }

    if (!['income', 'expense'].includes(item.type)) {
      throw new Error('Backup contains an invalid transaction type');
    }

    const type = item.type;

    const validCategories = type === 'income'
      ? incomeCategories
      : expenseCategories;

    const rawCategory = item.cat ?? item.category;

    const cat = validCategories.includes(rawCategory)
      ? rawCategory
      : type === 'income'
        ? 'Job'
        : 'Other';

    const method = methods.includes(item.method)
      ? item.method
      : 'Cash';

    const id = String(
      item.id || stableId({
        date,
        type,
        amount,
        cat,
        method,
        note: String(item.note || '')
      })
    );

    if (
      !id
      || id.length > 200
      || importedIds.has(id)
    ) {
      throw new Error('Backup contains duplicate or invalid IDs');
    }

    importedIds.add(id);

    const now = Date.now();

    const createdAt = Number(item.createdAt || item.ts) || now;
    const updatedAt = Number(item.updatedAt) || createdAt;

    const deletedAt = item.deletedAt == null
      ? null
      : Number(item.deletedAt);

    if (
      deletedAt !== null
      && (!Number.isFinite(deletedAt) || deletedAt <= 0)
    ) {
      throw new Error('Backup contains an invalid deletion timestamp');
    }

    return {
      id,
      userId,

      ts: Number(item.ts) || createdAt,

      amount,
      type,
      cat,
      method,

      note: String(item.note || '').slice(0, 60),
      date,

      createdAt,
      updatedAt,
      deletedAt,

      revision: Math.max(
        1,
        Number(item.revision) || 1
      )
    };
  });
}

/* ---------- atomic IndexedDB import ---------- */

async function writeImportedTransactions(imported, mode, userId) {
  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.TRANSACTIONS,
    'readwrite'
  );

  const completion = transactionDone(transaction);
  const store = transaction.objectStore(
    STORES.TRANSACTIONS
  );

  const request = store.index('userId').getAll(userId);

  request.onsuccess = () => {
    try {
      const existing = request.result;

      const existingIds = new Set(
        existing.map(item => String(item.id))
      );

      const existingKeys = new Set(
        existing
          .filter(item => item.deletedAt == null)
          .map(transactionKey)
      );

      const now = Date.now();

      if (mode === 'replace') {
        /*
         * Preserve old records as tombstones.
         * Imported records can restore matching IDs.
         */

        for (const item of existing) {
          if (item.deletedAt == null) {
            store.put({
              ...item,
              deletedAt: now,
              updatedAt: now,
              revision: (item.revision || 1) + 1
            });
          }
        }

        for (const item of imported) {
          store.put(item);
        }

        return;
      }

      for (const item of imported) {
        const id = String(item.id);
        const key = transactionKey(item);

        if (
          existingIds.has(id)
          || existingKeys.has(key)
        ) {
          continue;
        }

        store.add(item);

        existingIds.add(id);

        if (item.deletedAt == null) {
          existingKeys.add(key);
        }
      }

    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // Transaction may already have aborted.
      }

      console.error('Import transaction failed:', error);
    }
  };

  request.onerror = () => {
    try {
      transaction.abort();
    } catch {
      // Transaction may already have aborted.
    }
  };

  await completion;
}

/* ---------- import processing ---------- */

async function importFile(file) {
  if (!file) return;

  state.noLockUntil = Date.now() + 120000;

  try {
    const text = await file.text();

    let source;

    if (
      file.name.toLowerCase().endsWith('.csv')
      || file.type.includes('csv')
    ) {
      source = parseCSV(text);
    } else {
      const parsed = JSON.parse(text);

      if (Array.isArray(parsed)) {
        source = parsed;
      } else if (Array.isArray(parsed.transactions)) {
        source = parsed.transactions;
      } else if (Array.isArray(parsed.expenses)) {
        source = parsed.expenses;
      } else {
        throw new Error('Invalid backup format');
      }
    }

    const userId = await getLocalUserId();

    const imported = normalize(source, userId);

    if (!imported.length) {
      toast('No valid transactions found');
      return;
    }

    const choice = await ask(
      'Import backup',
      `${imported.length} transaction(s) found. Choose how to import them.`,
      [
        CANCEL,
        {
          label: 'Merge',
          v: 'merge'
        },
        {
          label: 'Replace all transactions',
          v: 'replace',
          cls: 'danger'
        }
      ]
    );

    if (!choice) return;

    await writeImportedTransactions(
      imported,
      choice,
      userId
    );

    const storage = await initializeTransactionStore();

    state.items = storage.transactions;

    markBackup();

    toast(
      choice === 'replace'
        ? `${imported.length} transactions restored`
        : 'Backup merged successfully'
    );

    document.dispatchEvent(
      new CustomEvent('expense-data-changed')
    );

  } catch (error) {
    console.error('Backup import failed:', error);

    toast(
      error instanceof SyntaxError
        ? 'Invalid backup file'
        : error.message || 'Could not import backup'
    );
  }
}

/* ---------- import file picker ---------- */

export function openImport() {
  const input = $('#fileIn');

  if (!input) {
    toast('Import input not found');
    return;
  }

  state.noLockUntil = Date.now() + 120000;

  input.value = '';
  input.click();
}

/* ---------- delete all application data ---------- */

export async function wipeData() {
  try {
    await resetApplicationData();
  } catch (error) {
    console.error('Data deletion failed:', error);
    toast(error.message || 'Could not delete application data');
  }
}

/* ---------- initialization ---------- */

let initialized = false;

export function setupBackup() {
  if (initialized) return;

  initialized = true;

  const input = $('#fileIn');

  if (!input) {
    console.error('Backup file input #fileIn was not found.');
    return;
  }

  input.addEventListener('change', async event => {
    const file = event.target.files?.[0];

    if (file) {
      await importFile(file);
    }
  });
}
