'use strict';

import {
  $,
  CATS,
  INCOME_CATS,
  METHODS,
  state,
  esc,
  today,
  money,
  savePrefs
} from './core.js';

import {
  toast,
  wiggle,
  ask,
  CANCEL
} from './ui.js';

import {
  getLocalUserId,
  initializeTransactionStore,
  createTransaction,
  updateTransaction,
  softDeleteTransaction
} from './storage/transaction-store.js';

import { syncTransactions } from './storage/cloud-sync.js';

/* ---------- connected views ---------- */

let renderHistory = () => {};
let renderSettings = () => {};

export function configureTransactionViews({
  renderHist,
  renderSet
}) {
  renderHistory = renderHist;
  renderSettings = renderSet;
}

/* ---------- operation protection ---------- */

let savingTransaction = false;
let deletingTransaction = false;

export async function resolveSyncConflict(transactionId, resolution) {
  const { resolveTransactionConflict } = await import('./storage/transaction-store.js');
  await resolveTransactionConflict(transactionId, resolution);

  const cloudUserId = state.auth?.cloudUserId;
  if (resolution === 'keep-local' && cloudUserId && state.unlocked) {
    await syncTransactions(cloudUserId);
  }

  if (cloudUserId && state.unlocked) {
    const storage = await initializeTransactionStore(cloudUserId);
    state.items = storage.transactions;
    document.dispatchEvent(new CustomEvent('expense-data-changed'));
  }
}

function syncAfterLocalChange() {
  const cloudUserId = state.auth?.cloudUserId;
  if (!cloudUserId) return;

  void syncTransactions(cloudUserId).catch(error => {
    console.warn('ExpenseTracker cloud sync deferred:', error);
    if (
      state.unlocked &&
      state.auth?.cloudUserId === cloudUserId
    ) {
      toast('Saved on this device. Cloud sync will retry when connected.');
    }
  });
}

/* ---------- tab navigation ---------- */

export function showTab(tab) {
  state.tab = tab;

  ['add', 'hist', 'set'].forEach(name => {
    $('#v-' + name).classList.toggle('on', name === tab);
  });

  document.querySelectorAll('.tabbar button').forEach(button => {
    button.classList.toggle(
      'on',
      button.dataset.tab === tab
    );
  });

  $('#views').scrollTop = 0;

  if (tab === 'add') {
    renderForm();
  } else if (tab === 'hist') {
    renderHistory();
  } else if (tab === 'set') {
    renderSettings();
  }
}

/* ---------- summary calculations ---------- */

function sums() {
  const currentDate = today();
  const currentMonth = currentDate.slice(0, 7);

  let todayExpense = 0;
  let monthExpense = 0;
  let monthIncome = 0;

  for (const item of state.items) {
    if (item.deletedAt != null) continue;

    if (item.type === 'expense') {
      if (item.date === currentDate) {
        todayExpense += item.amount;
      }

      if (item.date.startsWith(currentMonth)) {
        monthExpense += item.amount;
      }
    } else if (item.date.startsWith(currentMonth)) {
      monthIncome += item.amount;
    }
  }

  return {
    te: todayExpense,
    me: monthExpense,
    mi: monthIncome
  };
}

export function sumHTML(full) {
  const summary = sums();
  const net = summary.mi - summary.me;

  if (!full) {
    return `
      <div class="sum">
        <div>
          <small>Spent today</small>
          <b>${money(summary.te)}</b>
        </div>

        <div>
          <small>Spent this month</small>
          <b>${money(summary.me)}</b>
        </div>
      </div>
    `;
  }

  const monthName = new Date().toLocaleString('en-GB', {
    month: 'long'
  });

  return `
    <div class="card hero">
      <small>Spent today</small>

      <div class="big">${money(summary.te)}</div>

      <div class="grid3">
        <div>
          <small>${monthName} spent</small>
          <b>${money(summary.me)}</b>
        </div>

        <div>
          <small>${monthName} income</small>
          <b class="g">${money(summary.mi)}</b>
        </div>

        <div>
          <small>Net</small>
          <b class="${net < 0 ? 'r' : 'g'}">
            ${net < 0 ? '−' : ''}${money(Math.abs(net))}
          </b>
        </div>
      </div>
    </div>
  `;
}

/* ---------- category helpers ---------- */

function getCategories() {
  return state.form.type === 'income'
    ? INCOME_CATS
    : CATS;
}

function getDefaultCategory(type) {
  const categories = type === 'income'
    ? INCOME_CATS
    : CATS;

  const savedCategory = type === 'income'
    ? state.prefs.incomeCat
    : state.prefs.cat;

  const valid = categories.some(
    ([name]) => name === savedCategory
  );

  return valid
    ? savedCategory
    : type === 'income'
      ? 'Job'
      : 'Food';
}

function getCategoriesForType(type) {
  return type === 'income'
    ? INCOME_CATS
    : CATS;
}

/* ---------- category rendering ---------- */

function renderCategories() {
  const categories = getCategories();

  const heading = $('#categoryHeading');

  heading.textContent = state.form.type === 'income'
    ? 'Select income type'
    : 'Select expense type';

  $('#cats').innerHTML = categories.map(([name, icon]) => {
    const selected = name === state.form.cat;

    return `
      <button
        class="chip category-card${selected ? ' on' : ''}"
        data-v="${esc(name)}"
        type="button"
        aria-pressed="${selected}"
      >
        <span class="selection-icon" aria-hidden="true">${icon}</span>
        <span class="selection-label">${esc(name)}</span>
      </button>
    `;
  }).join('');
}

/* ---------- payment method rendering ---------- */

function renderMethods() {
  $('#meths').innerHTML = METHODS.map(([name, icon]) => {
    const selected = name === state.form.method;

    return `
      <button
        class="chip method-card${selected ? ' on' : ''}"
        data-v="${esc(name)}"
        type="button"
        aria-pressed="${selected}"
      >
        <span class="selection-icon" aria-hidden="true">${icon}</span>
        <span class="selection-label">${esc(name)}</span>
      </button>
    `;
  }).join('');
}

/* ---------- form construction ---------- */

function buildForm() {
  renderCategories();
  renderMethods();

  buildPad(
    $('#pad'),
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'b']
  );
}

function buildPad(element, keys) {
  element.innerHTML = keys.map(key => {
    return key === ''
      ? '<span></span>'
      : `<button data-k="${key}" type="button">${key === 'b' ? '⌫' : key}</button>`;
  }).join('');
}

/* ---------- amount display ---------- */

function renderAmt() {
  const amount = $('#amt');

  amount.textContent = state.form.amt || '0';

  amount.classList.toggle(
    'empty',
    !state.form.amt
  );

  amount.classList.toggle(
    'income',
    state.form.type === 'income'
  );
}

/* ---------- form rendering ---------- */

export function renderForm() {
  $('#sumAdd').innerHTML = sumHTML(false);

  document.querySelectorAll('#typeSeg button').forEach(button => {
    const selected = button.dataset.v === state.form.type;

    button.classList.toggle('on', selected);
    button.setAttribute('aria-pressed', String(selected));
  });

  renderCategories();
  renderMethods();

  const editing = !!state.form.editId;

  $('#editBar').hidden = !editing;
  $('#delBtn').hidden = !editing;

  $('#saveBtn').textContent = savingTransaction
    ? 'Saving...'
    : editing
      ? 'Update'
      : state.form.type === 'income'
        ? 'Save Income'
        : 'Save Expense';

  $('#saveBtn').disabled = savingTransaction;

  renderAmt();
}

/* ---------- reset form ---------- */

export function resetForm() {
  state.form.amt = '';
  state.form.editId = null;

  state.form.type = state.prefs.type === 'income'
    ? 'income'
    : 'expense';

  state.form.cat = getDefaultCategory(state.form.type);

  state.form.method = METHODS.some(
    ([name]) => name === state.prefs.method
  )
    ? state.prefs.method
    : 'Cash';

  $('#note').value = '';
  $('#date').value = today();
}

/* ---------- amount keypad ---------- */

function key(input) {
  let amount = state.form.amt;

  if (input === 'b') {
    amount = amount.slice(0, -1);
  } else if (input === '.') {
    if (amount.includes('.')) return;

    amount = (amount || '0') + '.';
  } else {
    if (amount === '0') {
      amount = '';
    }

    const [integerPart, decimalPart] = amount.split('.');

    if (
      decimalPart !== undefined
        ? decimalPart.length >= 2
        : integerPart.length >= 8
    ) {
      return;
    }

    amount += input;
  }

  state.form.amt = amount;

  renderAmt();
}

/* ---------- transaction saving ---------- */

export async function saveTx() {
  if (savingTransaction) return;

  const amount = Math.round(
    parseFloat(state.form.amt) * 100
  ) / 100;

  if (!(amount > 0)) {
    wiggle($('#amt'));
    return;
  }

  const record = {
    amount,
    type: state.form.type,
    cat: state.form.cat,
    method: state.form.method,
    note: $('#note').value.trim().slice(0, 60),
    date: $('#date').value || today()
  };

  const transactionId = state.form.editId;
  const wasEdit = !!transactionId;

  savingTransaction = true;

  const saveButton = $('#saveBtn');
  saveButton.disabled = true;
  saveButton.textContent = 'Saving...';

  try {
    const userId = await getLocalUserId();

    if (wasEdit) {
      await updateTransaction(
        userId,
        state.auth?.cloudUserId,
        transactionId,
        record
      );

      /*
       * Reload the cache after a successful update.
       * The database remains the source of truth.
       */

      const storage = await initializeTransactionStore(state.auth?.cloudUserId);

      state.items = storage.transactions;
    } else {
      const created = await createTransaction(
        userId,
        state.auth?.cloudUserId,
        record
      );

      state.items.push(created);
    }

    /* Remember the last selection for each transaction type. */

    if (record.type === 'income') {
      state.prefs.incomeCat = record.cat;
    } else {
      state.prefs.cat = record.cat;
    }

    state.prefs.method = record.method;
    state.prefs.type = record.type;

    savePrefs();

    syncAfterLocalChange();

    toast(
      `${wasEdit ? 'Updated' : 'Saved'} ${money(amount)} · ${record.cat}`
    );

    resetForm();

    if (wasEdit) {
      showTab('hist');
    } else {
      renderForm();
    }

  } catch (error) {
    console.error('Transaction save failed:', error);

    toast(
      'Could not save transaction. Please try again.'
    );

  } finally {
    savingTransaction = false;

    saveButton.disabled = false;

    renderForm();
  }
}

/* ---------- transaction editing ---------- */

export function startEdit(id) {
  const item = state.items.find(
    transaction => transaction.id === id
  );

  if (!item) return;

  state.form.editId = id;
  state.form.amt = String(item.amount);
  state.form.type = item.type;

  const validCategory = getCategoriesForType(item.type).some(
    ([name]) => name === item.cat
  );

  state.form.cat = validCategory
    ? item.cat
    : item.type === 'income'
      ? 'Job'
      : 'Food';

  state.form.method = METHODS.some(
    ([name]) => name === item.method
  )
    ? item.method
    : 'Cash';

  $('#note').value = item.note || '';
  $('#date').value = item.date;

  showTab('add');
}

/* ---------- transaction deletion ---------- */

async function deleteTransaction() {
  if (deletingTransaction || savingTransaction) return;

  const transactionId = state.form.editId;

  if (!transactionId) return;

  const result = await ask(
    'Delete this transaction?',
    'It will be removed from your history.',
    [
      {
        label: 'Delete',
        v: 1,
        cls: 'red'
      },
      CANCEL
    ]
  );

  if (!result) return;

  deletingTransaction = true;

  const deleteButton = $('#delBtn');
  deleteButton.disabled = true;

  try {
    const userId = await getLocalUserId();

    await softDeleteTransaction(
      userId,
      state.auth?.cloudUserId,
      transactionId
    );

    /*
     * The record is soft-deleted in IndexedDB.
     * It is removed from the visible transaction cache.
     */

    state.items = state.items.filter(
      item => item.id !== transactionId
    );

    syncAfterLocalChange();

    toast('Deleted');

    resetForm();

    showTab('hist');

  } catch (error) {
    console.error('Transaction deletion failed:', error);

    toast(
      'Could not delete transaction. Please try again.'
    );

  } finally {
    deletingTransaction = false;
    deleteButton.disabled = false;
  }
}

/* ---------- event listeners ---------- */

let initialized = false;

export function setupTransactions() {
  if (initialized) return;

  initialized = true;

  buildForm();

  /* Tab navigation */

  document.querySelector('.tabbar').addEventListener('click', event => {
    const button = event.target.closest('[data-tab]');

    if (button) {
      showTab(button.dataset.tab);
    }
  });

  /* Amount keypad */

  $('#pad').addEventListener('click', event => {
    const input = event.target.closest('[data-k]')?.dataset.k;

    if (input) {
      key(input);
    }
  });

  /* Expense / income selection */

  $('#typeSeg').addEventListener('click', event => {
    const value = event.target.closest('[data-v]')?.dataset.v;

    if (!['expense', 'income'].includes(value)) return;

    if (state.form.type === value) return;

    state.form.type = value;
    state.form.cat = getDefaultCategory(value);

    renderForm();
  });

  /* Category selection */

  $('#cats').addEventListener('click', event => {
    const value = event.target.closest('[data-v]')?.dataset.v;

    if (!value) return;

    const validCategory = getCategories().some(
      ([name]) => name === value
    );

    if (!validCategory) return;

    state.form.cat = value;

    if (state.form.type === 'income') {
      state.prefs.incomeCat = value;
    } else {
      state.prefs.cat = value;
    }

    savePrefs();

    renderForm();
  });

  /* Payment method selection */

  $('#meths').addEventListener('click', event => {
    const value = event.target.closest('[data-v]')?.dataset.v;

    if (!value) return;

    const validMethod = METHODS.some(
      ([name]) => name === value
    );

    if (!validMethod) return;

    state.form.method = value;

    renderForm();
  });

  /* Note keyboard shortcut */

  $('#note').addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.target.blur();

      saveTx();
    }
  });

  /* Save transaction */

  $('#saveBtn').addEventListener('click', saveTx);

  /* Cancel editing */

  $('#editCancel').addEventListener('click', () => {
    resetForm();
    renderForm();
  });

  /* Delete transaction */

  $('#delBtn').addEventListener('click', deleteTransaction);
}