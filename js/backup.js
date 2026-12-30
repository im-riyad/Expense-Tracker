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
  readTransactionsForBackup,
  importTransactionsAtomically
} from './storage/backup-store.js';

import {
  initializeTransactionStore
} from './storage/transaction-store.js';

import { syncTransactions } from './storage/cloud-sync.js';
import { recordProductAnalytics } from './monitoring.js';

import {
  resetApplicationData
} from './storage/reset.js';

const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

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

async function out(blob, filename, successMessage) {
  let url;

  try {
    url = URL.createObjectURL(blob);

    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';

    document.body.appendChild(link);
    link.click();
    link.remove();

    window.setTimeout(() => URL.revokeObjectURL(url), 10000);

    markBackup();
    toast(successMessage);
    return true;

  } catch (error) {
    console.error('Backup download failed:', error);
    toast('Could not download backup');
    return false;

  } finally {
    if (url) {
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  }
}

/* ---------- plaintext export confirmation ---------- */

async function confirmPlaintextExport(format) {
  const choice = await ask(
    `Export ${format} backup?`,
    'This file contains readable financial information, not encrypted database records. Anyone who obtains the file may read your transactions. Save it somewhere private and do not share it.',
    [
      CANCEL,
      {
        label: 'Export readable backup',
        v: 'export'
      }
    ]
  );

  return choice === 'export';
}

/* ---------- JSON export ---------- */

/*
 * JSON is the portable recovery format. It intentionally contains
 * decrypted transaction values so it can be restored on another device.
 * The user must confirm that the resulting file is readable plaintext.
 */
export async function exportJSON() {
  try {
    const confirmed = await confirmPlaintextExport('JSON');
    if (!confirmed) return;

    const { transactions } = await readTransactionsForBackup(state.auth?.cloudUserId);

    const backup = {
      app: 'ExpenseTracker',
      formatVersion: 4,
      dataProtection: 'plaintext-portable-backup',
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
        direction: item.direction,
        person: item.person,
        repayments: item.repayments,
        recordedAt: item.recordedAt || item.createdAt || item.ts,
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

    if (await out(
      blob,
      `ExpenseTracker-backup-${today()}.json`,
      'Readable JSON backup downloaded'
    )) void recordProductAnalytics('feature_used', 'backup_export');

  } catch (error) {
    console.error('JSON backup failed:', error);
    toast(error.message || 'Could not create JSON backup');
  }
}

/* ---------- CSV export ---------- */

function csvCell(value) {
  const text = String(value ?? '');
  return '"' + text.replace(/"/g, '""') + '"';
}

export async function exportCSV() {
  try {
    const confirmed = await confirmPlaintextExport('CSV');
    if (!confirmed) return;

    const { transactions } = await readTransactionsForBackup(state.auth?.cloudUserId);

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
        'direction',
        'person',
        'repayments',
        'recordedAt',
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
        item.direction || '',
        item.person || '',
        JSON.stringify(item.repayments || []),
        item.recordedAt || item.createdAt || item.ts,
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

    if (await out(
      blob,
      `ExpenseTracker-${today()}.csv`,
      'Readable CSV export downloaded'
    )) void recordProductAnalytics('feature_used', 'backup_export');

  } catch (error) {
    console.error('CSV export failed:', error);
    toast(error.message || 'Could not create CSV export');
  }
}

/* ---------- CSV parser ---------- */

function parseCSV(text) {
  text = text.replace(/^\uFEFF/, '');

  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    const next = text[index + 1];

    if (quoted) {
      if (char === '"' && next === '"') {
        cell += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }

      continue;
    }

    if (char === '"') {
      if (cell.length !== 0) {
        throw new Error('Invalid CSV quoting.');
      }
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

  if (quoted) {
    throw new Error('CSV file contains an unfinished quoted field.');
  }

  row.push(cell);

  if (row.some(value => value !== '')) {
    rows.push(row);
  }

  if (!rows.length) return [];

  const headers = rows.shift().map(value => value.trim());

  if (
    headers.length === 0
    || headers.some(header => !header)
    || new Set(headers).size !== headers.length
  ) {
    throw new Error('CSV headers are invalid or duplicated.');
  }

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
    item.note,
    item.direction || '',
    item.person || ''
  ]);
}

function stableId(item) {
  const value = transactionKey(item);
  let hash = 2166136261;

  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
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

    if (!['income', 'expense', 'debt'].includes(item.type)) {
      throw new Error('Backup contains an invalid transaction type');
    }

    const type = item.type;
    const validCategories = type === 'income'
      ? incomeCategories
      : expenseCategories;

    const rawCategory = item.cat ?? item.category;
    const cat = validCategories.includes(rawCategory)
      ? rawCategory
      : type === 'income' ? 'Job' : 'Other';

    const method = methods.includes(item.method)
      ? item.method
      : 'Cash';

    const note = String(item.note || '').slice(0, 60);
    const direction = type === 'debt' ? String(item.direction || '') : undefined;
    const person = type === 'debt' ? String(item.person || '').trim().slice(0, 80) : undefined;
    let repayments = [];
    if (type === 'debt') {
      if (!['i-owe', 'owed-to-me'].includes(direction) || !person) throw new Error('Backup contains an invalid debt record.');
      try { repayments = typeof item.repayments === 'string' ? JSON.parse(item.repayments || '[]') : (item.repayments || []); } catch { throw new Error('Backup contains invalid debt repayment history.'); }
      if (!Array.isArray(repayments)) throw new Error('Backup contains invalid debt repayment history.');
      let repaidTotal = 0;
      for (const payment of repayments) {
        const paid = Number(payment?.amount);
        if (!Number.isFinite(paid) || paid <= 0 || !validDate(String(payment.date || '')) || !methods.includes(payment.method)) throw new Error('Backup contains an invalid debt repayment.');
        repaidTotal += paid;
      }
      if (repaidTotal > amount + 0.000001) throw new Error('Backup repayments exceed the original debt amount.');
    }
    const id = String(item.id || stableId({
      date,
      type,
      amount,
      cat,
      method,
      note,
      direction,
      person
    }));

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
    const ts = Number(item.ts) || createdAt;
    const recordedAt = Number(item.recordedAt || createdAt || ts);
    const revision = Number(item.revision) || 1;

    const deletedAt = item.deletedAt == null || item.deletedAt === ''
      ? null
      : Number(item.deletedAt);

    if (
      !Number.isFinite(createdAt)
      || createdAt <= 0
      || !Number.isFinite(updatedAt)
      || updatedAt <= 0
      || !Number.isFinite(ts)
      || ts <= 0
      || !Number.isFinite(recordedAt)
      || recordedAt <= 0
      || !Number.isFinite(revision)
      || revision < 1
      || (deletedAt !== null && (!Number.isFinite(deletedAt) || deletedAt <= 0))
    ) {
      throw new Error('Backup contains invalid transaction metadata');
    }

    return {
      id,
      userId,
      ts,
      amount,
      type,
      cat,
      method,
      note,
      date,
      recordedAt,
      ...(type === 'debt' ? { direction, person, repayments } : {}),
      createdAt,
      updatedAt,
      deletedAt,
      revision: Math.floor(revision)
    };
  });
}

/* ---------- import processing ---------- */

async function importFile(file) {
  if (!file) return;

  if (file.size > MAX_IMPORT_BYTES) {
    toast('Backup file is too large (maximum 25 MB).');
    return;
  }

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
      } else if (
        parsed?.app
        && parsed.app !== 'ExpenseTracker'
      ) {
        throw new Error('This backup belongs to a different application.');
      } else if (Array.isArray(parsed.transactions)) {
        source = parsed.transactions;
      } else if (Array.isArray(parsed.expenses)) {
        source = parsed.expenses;
      } else {
        throw new Error('Invalid backup format');
      }
    }

    const { userId } = await readTransactionsForBackup(state.auth?.cloudUserId);
    const imported = normalize(source, userId);

    if (!imported.length) {
      toast('No valid transactions found');
      return;
    }

    const choice = await ask(
      'Import backup',
      `${imported.length} transaction(s) found. Imported records will be encrypted with this device's current data key. Choose how to import them.`,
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

    await importTransactionsAtomically(
      imported,
      choice,
      state.auth?.cloudUserId
    );
    void recordProductAnalytics('feature_used', 'backup_import');

    const storage = await initializeTransactionStore(
      state.auth?.cloudUserId
    );
    state.items = storage.transactions;

    toast(
      choice === 'replace'
        ? `${imported.length} transactions restored`
        : 'Backup merged successfully'
    );

    document.dispatchEvent(
      new CustomEvent('expense-data-changed')
    );

    const cloudUserId = state.auth?.cloudUserId;
    if (cloudUserId) {
      void syncTransactions(cloudUserId).catch(error => {
        console.warn('Imported backup cloud sync deferred:', error);
        toast('Backup restored on this device. Cloud sync will retry when connected.');
      });
    }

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
    if (file) await importFile(file);
  });
}
