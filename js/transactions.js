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
  uid,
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
import { recordProductAnalytics } from './monitoring.js';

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
let repaymentDebtId = null;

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

export function getCashflowEventsForDate(date) {
  const events = [];
  const add = (eventDate, type, amount, category, source) => {
    const value = Number(amount);
    if (typeof eventDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return;
    if (!Number.isFinite(value) || value <= 0) return;
    events.push({ date: eventDate, type, amount: value, category: category || 'Other', source });
  };

  for (const item of state.items) {
    if (item.deletedAt != null) continue;
    if (item.type === 'expense' || item.type === 'income') {
      add(item.date, item.type, item.amount, item.cat, 'regular');
      continue;
    }
    if (item.type !== 'debt') continue;
    const repayments = Array.isArray(item.repayments) ? item.repayments : [];
    if (item.direction === 'owed-to-me') {
      add(item.date, 'expense', item.amount, item.cat, 'lent');
      for (const payment of repayments) add(payment.date, 'income', payment.amount, item.cat, 'repayment-received');
    } else if (item.direction === 'i-owe') {
      for (const payment of repayments) add(payment.date, 'expense', payment.amount, item.cat, 'repayment-paid');
    }
  }
  return date ? events.filter(event => event.date === date) : events;
}

function sums() {
  const currentDate = today();
  const currentMonth = currentDate.slice(0, 7);
  const totals = { te: 0, me: 0, ti: 0, mi: 0, debtLentMonth: 0, debtPaidMonth: 0, debtReceivedMonth: 0 };
  for (const event of getCashflowEventsForDate()) {
    const isToday = event.date === currentDate;
    const isThisMonth = event.date.startsWith(currentMonth);
    if (event.type === 'expense') {
      if (isToday) totals.te += event.amount;
      if (isThisMonth) totals.me += event.amount;
    } else {
      if (isToday) totals.ti += event.amount;
      if (isThisMonth) totals.mi += event.amount;
    }
    if (isThisMonth && event.source === 'lent') totals.debtLentMonth += event.amount;
    if (isThisMonth && event.source === 'repayment-paid') totals.debtPaidMonth += event.amount;
    if (isThisMonth && event.source === 'repayment-received') totals.debtReceivedMonth += event.amount;
  }
  return totals;
}

export function sumHTML(full) {
  const summary = sums();
  const net = summary.mi - summary.me;

  if (!full) {
    return `
      <div class="sum">
        <div>
          <small>Spent today</small>
          <b class="amount-expense">${money(summary.te)}</b>
        </div>

        <div>
          <small>Spent this month</small>
          <b class="amount-expense">${money(summary.me)}</b>
        </div>
      </div>
    `;
  }

  return `
    <section class="history-dashboard">
      <div class="history-dashboard-heading">
        <div>
          <strong>Financial overview</strong>
          <small>Today and this month</small>
        </div>
      </div>

      <div class="history-metrics">
        <div class="history-metric">
          <small>Spent today</small>
          <strong class="amount-expense">${money(summary.te)}</strong>
        </div>
        <div class="history-metric">
          <small>Spent this month</small>
          <strong class="amount-expense">${money(summary.me)}</strong>
        </div>
        <div class="history-metric">
          <small>Income today</small>
          <strong class="amount-income">${money(summary.ti)}</strong>
        </div>
        <div class="history-metric">
          <small>Income this month</small>
          <strong class="amount-income">${money(summary.mi)}</strong>
        </div>
        <div class="history-metric net-metric">
          <small>Net this month</small>
          <strong class="${net < 0 ? 'r' : 'g'}">${net < 0 ? '−' : ''}${money(Math.abs(net))}</strong>
          <small>Monthly income minus monthly expenses</small>
        </div>
      </div>
      <section class="debt-cashflow" aria-label="Debt cash flow this month">
        <strong>Debt cash flow this month</strong>
        <div class="debt-cashflow-grid">
          <div><small>Money lent · expense</small><b class="amount-expense">${money(summary.debtLentMonth)}</b></div>
          <div><small>Repayments paid · expense</small><b class="amount-expense">${money(summary.debtPaidMonth)}</b></div>
          <div><small>Repayments received · income</small><b class="amount-income">${money(summary.debtReceivedMonth)}</b></div>
        </div>
        <small class="debt-cashflow-note">Borrowed principal is not counted as income. Debt activity is included in the totals above.</small>
      </section>
    </section>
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
    : type === 'debt'
      ? state.prefs.debtCat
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
    : state.form.type === 'debt'
      ? 'Select debt category'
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

  amount.classList.toggle(
    'debt',
    state.form.type === 'debt'
  );

  amount.classList.toggle(
    'expense',
    state.form.type === 'expense'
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
  const isDebt = state.form.type === 'debt';
  const isRepayment = !!repaymentDebtId;

  // A debt cannot be converted to income/expense while editing, because that would discard its repayment ledger.
  $('#typeSeg').hidden = isRepayment || (editing && isDebt);
  $('#debtDirection').hidden = !isDebt || isRepayment || editing;
  $('#personRow').hidden = !isDebt || isRepayment;
  $('#categorySection').hidden = isRepayment;
  $('#note').hidden = isRepayment;
  $('#repaymentInfo').hidden = !isRepayment;
  $('#note').placeholder = isDebt ? 'Reason / details (optional)' : 'Note (optional)';

  document.querySelectorAll('#debtDirection button').forEach(button => {
    const selected = button.dataset.debtDirection === state.form.direction;
    button.classList.toggle('on', selected);
    button.setAttribute('aria-pressed', String(selected));
  });

  if (isRepayment) {
    const debt = state.items.find(item => item.id === repaymentDebtId);
    const repaid = (debt?.repayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
    const remaining = Math.max(0, Number(debt?.amount || 0) - repaid);
    $('#repaymentInfo').innerHTML = debt
      ? `<strong>${esc(debt.direction === 'i-owe' ? `You are paying back ${debt.person}` : `You are collecting money from ${debt.person}`)}</strong><small>Outstanding: ${money(remaining)}</small>`
      : 'Debt record unavailable';
  }

  $('#editBar').hidden = !editing;
  $('#delBtn').hidden = !editing;

  $('#saveBtn').textContent = savingTransaction
    ? 'Saving...'
    : isRepayment
      ? (state.items.find(item => item.id === repaymentDebtId)?.direction === 'i-owe' ? 'Record Payment' : 'Record Collection')
      : editing
        ? 'Update'
        : state.form.type === 'income'
          ? 'Save Income'
          : state.form.type === 'debt'
            ? 'Save Debt'
            : 'Save Expense';

  $('#saveBtn').disabled = savingTransaction;

  renderAmt();
}

/* ---------- reset form ---------- */

export function resetForm() {
  state.form.amt = '';
  state.form.editId = null;

  repaymentDebtId = null;
  state.form.type = ['income', 'debt'].includes(state.prefs.type)
    ? state.prefs.type
    : 'expense';
  state.form.direction = state.prefs.debtDirection === 'owed-to-me'
    ? 'owed-to-me'
    : 'i-owe';

  state.form.cat = getDefaultCategory(state.form.type);

  state.form.method = METHODS.some(
    ([name]) => name === state.prefs.method
  )
    ? state.prefs.method
    : 'Cash';

  $('#note').value = '';
  $('#person').value = '';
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
  const amount = Math.round(parseFloat(state.form.amt) * 100) / 100;
  if (!(amount > 0)) { wiggle($('#amt')); return; }

  const date = $('#date').value || today();
  const transactionId = state.form.editId;
  const wasEdit = !!transactionId;
  const repaymentId = repaymentDebtId;
  const debtPerson = $('#person').value.trim().slice(0, 80);

  if (state.form.type === 'debt' && !repaymentId && !debtPerson) {
    wiggle($('#person'));
    toast('Enter the person’s name.');
    return;
  }

  savingTransaction = true;
  const saveButton = $('#saveBtn');
  saveButton.disabled = true;
  saveButton.textContent = 'Saving...';

  try {
    const userId = await getLocalUserId();

    if (repaymentId) {
      const debt = state.items.find(item => item.id === repaymentId && item.type === 'debt');
      if (!debt) throw new Error('Debt record not found.');
      const alreadyRepaid = (debt.repayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
      const remaining = Math.max(0, debt.amount - alreadyRepaid);
      if (amount > remaining + 0.000001) throw new Error('Repayment cannot exceed the outstanding balance.');

      const repayments = [...(debt.repayments || []), {
        id: uid(), amount, date, method: state.form.method, ts: Date.now()
      }];
      await updateTransaction(userId, state.auth?.cloudUserId, repaymentId, {
        amount: debt.amount, type: 'debt', direction: debt.direction,
        person: debt.person, cat: debt.cat, method: debt.method,
        note: debt.note || '', date: debt.date, repayments
      });
    } else {
      const record = {
        amount, type: state.form.type, cat: state.form.cat,
        method: state.form.method, note: $('#note').value.trim().slice(0, 60), date
      };
      if (record.type === 'debt') {
        record.direction = state.form.direction === 'owed-to-me' ? 'owed-to-me' : 'i-owe';
        record.person = debtPerson;
        record.repayments = wasEdit
          ? (state.items.find(item => item.id === transactionId)?.repayments || [])
          : [];
      }

      if (wasEdit) {
        await updateTransaction(userId, state.auth?.cloudUserId, transactionId, record);
      } else {
        const created = await createTransaction(userId, state.auth?.cloudUserId, record);
        state.items.push(created);
      }
    }

    const storage = await initializeTransactionStore(state.auth?.cloudUserId);
    state.items = storage.transactions;

    if (!repaymentId) {
      if (state.form.type === 'income') state.prefs.incomeCat = state.form.cat;
      else if (state.form.type === 'debt') {
        state.prefs.debtCat = state.form.cat;
        state.prefs.debtDirection = state.form.direction;
      } else state.prefs.cat = state.form.cat;
      state.prefs.method = state.form.method;
      state.prefs.type = state.form.type;
      savePrefs();
    }

    if (!wasEdit && !repaymentId) {
      const feature = state.form.type === 'income' ? 'add_income'
        : state.form.type === 'debt' ? 'add_debt' : 'add_expense';
      void recordProductAnalytics('feature_used', feature);
    }

    syncAfterLocalChange();
    toast(repaymentId
      ? `Repayment recorded · ${money(amount)}`
      : `${wasEdit ? 'Updated' : 'Saved'} ${money(amount)} · ${state.form.type === 'debt' ? 'Debt' : state.form.cat}`);

    resetForm();
    if (wasEdit || repaymentId) showTab('hist');
    else renderForm();
  } catch (error) {
    console.error('Transaction save failed:', error);
    toast(error.message || 'Could not save transaction. Please try again.');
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

  repaymentDebtId = null;
  state.form.editId = id;
  state.form.amt = String(item.amount);
  state.form.type = item.type;
  state.form.direction = item.direction || 'i-owe';
  $('#person').value = item.person || '';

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

export function startRepayment(id) {
  const debt = state.items.find(item => item.id === id && item.type === 'debt' && item.deletedAt == null);
  if (!debt) return;
  const repaid = (debt.repayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
  if (debt.amount - repaid <= 0.000001) { toast('This debt is already settled.'); return; }
  repaymentDebtId = id;
  state.form.editId = null;
  state.form.amt = '';
  state.form.type = 'debt';
  state.form.method = debt.method || 'Cash';
  $('#date').value = today();
  $('#note').value = '';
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
      if (button.dataset.tab === 'hist') void recordProductAnalytics('feature_used', 'view_history');
      if (button.dataset.tab === 'set') void recordProductAnalytics('feature_used', 'settings_open');
    }
  });

  /* Amount keypad */

  $('#pad').addEventListener('click', event => {
    const input = event.target.closest('[data-k]')?.dataset.k;

    if (input) {
      key(input);
    }
  });

  /* Expense / income / debt selection */

  $('#typeSeg').addEventListener('click', event => {
    const value = event.target.closest('[data-v]')?.dataset.v;

    if (!['expense', 'income', 'debt'].includes(value)) return;

    if (state.form.type === value) return;

    state.form.type = value;
    state.form.cat = getDefaultCategory(value);

    renderForm();
  });

  $('#debtDirection').addEventListener('click', event => {
    const value = event.target.closest('[data-debt-direction]')?.dataset.debtDirection;
    if (!['i-owe', 'owed-to-me'].includes(value)) return;
    state.form.direction = value;
    state.prefs.debtDirection = value;
    savePrefs();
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

    if (state.form.type === 'income') state.prefs.incomeCat = value;
    else if (state.form.type === 'debt') state.prefs.debtCat = value;
    else state.prefs.cat = value;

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