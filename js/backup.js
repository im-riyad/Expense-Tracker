
'use strict';

import {
  $,
  K,
  CATS,
  METHODS,
  state,
  today,
  uid,
  persist,
  savePrefs
} from './core.js';

import {
  toast,
  ask,
  CANCEL
} from './ui.js';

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

/* ---------- JSON export ---------- */

export function exportJSON() {
  const backup = {
    app: 'taka-tracker',
    version: 1,
    exportedAt: new Date().toISOString(),
    email: state.auth?.email || '',
    expenses: state.items
  };

  const blob = new Blob(
    [JSON.stringify(backup, null, 2)],
    { type: 'application/json;charset=utf-8' }
  );

  out(blob, `expense-backup-${today()}.json`);
}

/* ---------- CSV export ---------- */

function csvCell(value) {
  const text = String(value ?? '');
  return '"' + text.replace(/"/g, '""') + '"';
}

export function exportCSV() {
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
    ...state.items.map(item => [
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

  out(blob, `expense-backup-${today()}.csv`);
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

  const headers = rows.shift().map(value => value.trim());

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

/* ---------- import normalization ---------- */

function normalize(items) {
  if (!Array.isArray(items)) return [];

  const categories = CATS.map(item => item[0]);
  const methods = METHODS.map(item => item[0]);

  return items
    .map(item => {
      const amount = Number(item.amount);
      const date = String(item.date || '');

      if (
        !Number.isFinite(amount)
        || amount <= 0
        || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      ) {
        return null;
      }

      const year = Number(date.slice(0, 4));
      const month = Number(date.slice(5, 7));
      const day = Number(date.slice(8, 10));

      const parsedDate = new Date(year, month - 1, day);

      if (
        Number.isNaN(parsedDate.getTime())
        || parsedDate.getFullYear() !== year
        || parsedDate.getMonth() !== month - 1
        || parsedDate.getDate() !== day
      ) {
        return null;
      }

      const rawCategory = item.cat ?? item.category;
      const rawTimestamp = item.ts ?? item.created;

      const category = categories.includes(rawCategory)
        ? rawCategory
        : 'Other';

      const method = methods.includes(item.method)
        ? item.method
        : 'Cash';

      return {
        id: String(item.id || uid()),
        ts: Number(rawTimestamp) || Date.now(),
        amount,
        type: item.type === 'income' ? 'income' : 'expense',
        cat: category,
        method,
        note: String(item.note || ''),
        date
      };
    })
    .filter(Boolean);
}

/* ---------- import processing ---------- */

async function importFile(file) {
  if (!file) return;

  state.noLockUntil = Date.now() + 120000;

  try {
    const text = await file.text();

    let imported;

    if (
      file.name.toLowerCase().endsWith('.csv')
      || file.type.includes('csv')
    ) {
      imported = normalize(parseCSV(text));
    } else {
      const parsed = JSON.parse(text);

      if (Array.isArray(parsed)) {
        imported = normalize(parsed);
      } else if (Array.isArray(parsed.expenses)) {
        imported = normalize(parsed.expenses);
      } else {
        throw new Error('Invalid backup format');
      }
    }

    if (!imported.length) {
      toast('No valid transactions found');
      return;
    }

    const choice = await ask(
      'Import backup',
      `${imported.length} valid transaction(s) found. Choose how to import them.`,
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

    const oldItems = state.items;

    if (choice === 'replace') {
      state.items = imported;
    } else {
      const existingIds = new Set(
        state.items.map(item => item.id)
      );

      const additions = [];

      for (const item of imported) {
        if (existingIds.has(item.id)) continue;

        additions.push(item);
        existingIds.add(item.id);
      }

      if (!additions.length) {
        toast('No new transactions to merge');
        return;
      }

      state.items = [...state.items, ...additions];
    }

    if (!persist()) {
      state.items = oldItems;
      toast('Could not save imported transactions');
      return;
    }

    markBackup();

    toast(
      choice === 'replace'
        ? `${imported.length} transactions restored`
        : `${state.items.length - oldItems.length} transactions added`
    );

    document.dispatchEvent(
      new CustomEvent('expense-data-changed')
    );

  } catch (error) {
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
    localStorage.removeItem(K.auth);
    localStorage.removeItem(K.data);
    localStorage.removeItem(K.prefs);

    location.reload();
  } catch {
    toast('Could not erase app data');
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
