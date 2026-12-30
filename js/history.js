
'use strict';

import {
  $,
  CAT_IC,
  CATS,
  INCOME_CATS,
  state,
  esc,
  today,
  dstr,
  parseD,
  money
} from './core.js';

import { toast, ask, CANCEL } from './ui.js';

/* ---------- connected transaction functions ---------- */

let getSummaryHTML = () => '';
let editTransaction = () => {};
let startDebtRepayment = () => {};
let resolveConflict = async () => {};

const DEFAULT_HISTORY_FILTERS = { search: '', type: 'all', category: 'all', from: '', to: '' };
let historyFilters = { ...DEFAULT_HISTORY_FILTERS };

function historyFilterHTML() {
  const categoryOptions = [...CATS, ...INCOME_CATS].map(([name]) =>
    `<option value="${esc(name)}" ${historyFilters.category === name ? 'selected' : ''}>${esc(name)}</option>`
  ).join('');
  return `
    <section class="history-filters" aria-label="Filter transaction history">
      <div class="history-filters-heading">
        <strong>Find transactions</strong>
        <small>Filters apply to regular history below.</small>
      </div>
      <input id="historySearch" type="search" placeholder="Search note, person, category or method" value="${esc(historyFilters.search)}" autocomplete="off">
      <div class="history-filter-grid">
        <label><span>Type</span><select id="historyType">
          <option value="all" ${historyFilters.type === 'all' ? 'selected' : ''}>All types</option>
          <option value="expense" ${historyFilters.type === 'expense' ? 'selected' : ''}>Expense</option>
          <option value="income" ${historyFilters.type === 'income' ? 'selected' : ''}>Income</option>
          <option value="debt" ${historyFilters.type === 'debt' ? 'selected' : ''}>Debt</option>
        </select></label>
        <label><span>Category</span><select id="historyCategory">
          <option value="all" ${historyFilters.category === 'all' ? 'selected' : ''}>All categories</option>
          ${categoryOptions}
        </select></label>
        <label><span>From</span><input id="historyFrom" type="date" value="${esc(historyFilters.from)}"></label>
        <label><span>To</span><input id="historyTo" type="date" value="${esc(historyFilters.to)}"></label>
      </div>
      <div class="history-filter-actions">
        <button type="button" class="primary" id="applyHistoryFilters">Apply filters</button>
        <button type="button" class="link" id="clearHistoryFilters">Clear</button>
      </div>
    </section>
  `;
}

function matchesHistoryFilters(item) {
  if (historyFilters.type !== 'all' && item.type !== historyFilters.type) return false;
  if (historyFilters.category !== 'all' && item.cat !== historyFilters.category) return false;
  if (historyFilters.from && item.date < historyFilters.from) return false;
  if (historyFilters.to && item.date > historyFilters.to) return false;
  const query = historyFilters.search.trim().toLocaleLowerCase();
  if (query) {
    const searchable = [item.note, item.person, item.cat, item.method,
      item.direction === 'i-owe' ? 'i owe' : item.direction === 'owed-to-me' ? 'owed to me' : ''
    ].filter(Boolean).join(' ').toLocaleLowerCase();
    if (!searchable.includes(query)) return false;
  }
  return true;
}

export function configureHistory({
  sumHTML,
  startEdit,
  startRepayment,
  onResolveConflict
}) {
  getSummaryHTML = sumHTML;
  editTransaction = startEdit;
  startDebtRepayment = startRepayment;
  resolveConflict = onResolveConflict;
}

/* ---------- date labels ---------- */

function dayLabel(date) {
  if (date === today()) {
    return 'Today';
  }

  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);

  if (date === dstr(yesterday)) {
    return 'Yesterday';
  }

  return parseD(date).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
}

/* ---------- immutable timestamp formatting ---------- */

function formatTime(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Time unavailable';

  const date = new Date(timestamp);
  const hours = date.getHours();
  const hour12 = hours % 12 || 12;
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const period = hours < 12 ? 'AM' : 'PM';

  return `${String(hour12).padStart(2, '0')}:${minutes} ${period}`;
}

function transactionTime(item) {
  return formatTime(item.recordedAt || item.createdAt || item.ts);
}

/* ---------- history rendering ---------- */

function historyReportHTML(items) {
  const report = items.reduce((totals, item) => {
    if (item.type === 'expense') {
      totals.expenses += Number(item.amount || 0);
      totals.expenseCount += 1;
    } else if (item.type === 'income') {
      totals.income += Number(item.amount || 0);
      totals.incomeCount += 1;
    } else if (item.type === 'debt') {
      const repaid = (item.repayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
      const outstanding = Math.max(0, Number(item.amount || 0) - repaid);
      if (item.direction === 'i-owe') totals.iOwe += outstanding;
      else if (item.direction === 'owed-to-me') totals.owedToMe += outstanding;
      totals.debtCount += 1;
    }
    return totals;
  }, { expenses: 0, income: 0, expenseCount: 0, incomeCount: 0, debtCount: 0, iOwe: 0, owedToMe: 0 });

  const net = report.income - report.expenses;
  const netClass = net > 0 ? 'g' : net < 0 ? 'r' : '';
  const cards = [
    ['Transactions', String(items.length), ''],
    ['Expenses', money(report.expenses), 'r'],
    ['Income', money(report.income), 'g'],
    ['Net balance', money(net), netClass],
    ['I owe', money(report.iOwe), 'r'],
    ['Owed to me', money(report.owedToMe), 'g']
  ];

  return `
    <section class="history-report" aria-label="Filtered history summary">
      <div class="history-report-heading">
        <strong>Filtered overview</strong>
        <small>Updates when you apply history filters. Debt stays separate from income and expenses.</small>
      </div>
      <div class="history-report-grid">
        ${cards.map(([label, value, tone]) => `
          <div class="history-report-card">
            <small>${label}</small>
            <strong class="${tone}">${value}</strong>
          </div>
        `).join('')}
      </div>
      <small class="history-report-footnote">${report.expenseCount} expense · ${report.incomeCount} income · ${report.debtCount} debt records</small>
    </section>
  `;
}

export function renderHist() {
  let html = getSummaryHTML(true);
  const list = [...state.items].filter(item => item.deletedAt == null && matchesHistoryFilters(item)).sort((a, b) => {
    return b.date.localeCompare(a.date) || b.ts - a.ts;
  });

  const activeDebts = state.items.filter(item => item.type === 'debt' && item.deletedAt == null);
  if (activeDebts.length) {
    const owedByMe = activeDebts.filter(item => item.direction === 'i-owe').reduce((sum, item) => sum + Math.max(0, item.amount - (item.repayments || []).reduce((paid, payment) => paid + Number(payment.amount || 0), 0)), 0);
    const owedToMe = activeDebts.filter(item => item.direction === 'owed-to-me').reduce((sum, item) => sum + Math.max(0, item.amount - (item.repayments || []).reduce((paid, payment) => paid + Number(payment.amount || 0), 0)), 0);
    html += `<section class="debt-summary"><div><small>I owe</small><strong>${money(owedByMe)}</strong></div><div><small>Owed to me</small><strong>${money(owedToMe)}</strong></div></section>`;
  }

  const todayExpenses = state.items.filter(item =>
    item.deletedAt == null
    && item.type === 'expense'
    && item.date === today()
  );

  const categoryRows = CATS.map(([category, icon]) => {
    const matching = todayExpenses.filter(item => item.cat === category);
    const total = matching.reduce((sum, item) => sum + Number(item.amount || 0), 0);

    return `
      <div class="category-breakdown-item">
        <span class="category-breakdown-icon">${icon}</span>
        <span class="category-breakdown-name">${esc(category)}</span>
        <span class="category-breakdown-count">${matching.length} ${matching.length === 1 ? 'transaction' : 'transactions'}</span>
        <strong>${money(total)}</strong>
      </div>
    `;
  }).join('');

  html += `
    <section class="category-breakdown">
      <div class="category-breakdown-heading">
        <strong>Today's expenses by category</strong>
        <small>Transaction count and total spent today</small>
      </div>
      <div class="category-breakdown-list">${categoryRows}</div>
    </section>
    ${historyFilterHTML()}
    ${historyReportHTML(list)}
    <div class="history-list-heading">Regular history</div>
  `;

  if (!state.items.length) {
    $('#v-hist').innerHTML = html
      + '<div class="empty-s">No transactions yet.<br>Add your first one from the Add tab.</div>';

    return;
  }

  const deletedConflicts = state.items.filter(item => item.deletedAt != null && item.syncConflict);

  const shown = list.slice(0, state.histLimit);

  if (!list.length) html += '<div class="empty-s">No transactions match these filters.</div>';

  let currentDate = null;
  let buffer = '';
  let dayExpense = 0;

  const flush = () => {
    if (currentDate !== null) {
      html += `
        <div class="dh">
          <span>${esc(dayLabel(currentDate))}</span>
          <span>${dayExpense ? '−' + money(dayExpense) : ''}</span>
        </div>

        <div class="list">
          ${buffer}
        </div>
      `;
    }
  };

  for (const item of shown) {
    if (item.date !== currentDate) {
      flush();

      currentDate = item.date;
      buffer = '';
      dayExpense = 0;
    }

    if (item.type === 'expense') {
      dayExpense += item.amount;
    }

    if (item.type === 'debt') {
      const repaid = (item.repayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
      const remaining = Math.max(0, item.amount - repaid);
      const settled = remaining <= 0.000001;
      buffer += `
        <div class="debt-entry">
          <button class="tx" data-id="${esc(item.id)}">
            <span class="ic">${CAT_IC[item.cat] || '🤝'}</span>
            <span class="mid">
              <b>${esc(item.person)} · ${esc(item.note || item.cat)}</b>
              <small>${item.direction === 'i-owe' ? 'I owe' : 'Owed to me'} · ${esc(item.cat)}</small>
            <small class="tx-time">Recorded ${esc(transactionTime(item))}</small>
            </span>
            <span class="a ${item.direction === 'i-owe' ? 'debt-out' : 'debt-in'}">${money(remaining)}</span>
          </button>
          <div class="debt-entry-footer">
            <small>${settled ? 'Settled' : 'Outstanding'} · Original ${money(item.amount)} · Repaid ${money(repaid)}</small>
            ${settled ? '<span class="settled-label">Settled</span>' : `<button type="button" class="lnk" data-repay="${esc(item.id)}">Record repayment</button>`}
          </div>
          ${(item.repayments || []).length ? `
            <details class="repayment-history">
              <summary>Repayment history (${item.repayments.length})</summary>
              ${item.repayments.slice().sort((a,b) => String(b.date).localeCompare(String(a.date)) || Number(b.ts || 0) - Number(a.ts || 0)).map(payment => `<div><span>${esc(payment.date)} · ${esc(formatTime(payment.ts))} · ${esc(payment.method)}</span><strong>${money(payment.amount)}</strong></div>`).join('')}
            </details>
          ` : ''}
          ${item.syncConflict ? `
            <div class="sync-conflict" style="padding:10px 12px;border:1px solid var(--line);border-radius:12px">
              <strong>Conflicting debt edit detected</strong>
              <small style="display:block;margin:5px 0 9px">Choose which debt record version to keep.</small>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button type="button" class="lnk" data-conflict-local="${esc(item.id)}">Keep this device's edit</button>
                <button type="button" class="lnk" data-conflict-cloud="${esc(item.id)}">Use cloud version</button>
              </div>
            </div>
          ` : ''}
        </div>
      `;
    } else {
      buffer += `
        <button class="tx" data-id="${esc(item.id)}">
          <span class="ic">${CAT_IC[item.cat] || '✨'}</span>
          <span class="mid">
            <b>${esc(item.note || item.cat)}</b>
            <small>${esc(item.cat)} · ${esc(item.method)}</small>
            <small class="tx-time">Recorded ${esc(transactionTime(item))}</small>
          </span>
          <span class="a ${item.type}">
            ${item.type === 'income' ? '+' : '−'}${money(item.amount)}
          </span>
        </button>
        ${item.syncConflict ? `
          <div class="sync-conflict" style="padding:10px 12px;margin:0 0 10px;border:1px solid var(--line);border-radius:12px">
            <strong>Conflicting edit detected</strong>
            <small style="display:block;margin:5px 0 9px">This device and the cloud have different versions. Choose which version to keep.</small>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="lnk" data-conflict-local="${esc(item.id)}">Keep this device's edit</button>
              <button type="button" class="lnk" data-conflict-cloud="${esc(item.id)}">Use cloud version</button>
            </div>
          </div>
        ` : ''}
      `;
    }
  }

  flush();

  if (list.length > state.histLimit) {
    html += `
      <button
        class="link"
        id="more"
        style="width:100%;margin-top:8px"
      >
        Show more (${list.length - state.histLimit} older)
      </button>
    `;
  }

  if (deletedConflicts.length) {
    html += `
      <section style="margin-top:18px">
        <div class="gt">Deleted transaction conflicts</div>
        ${deletedConflicts.map(item => `
          <div class="sync-conflict" style="padding:12px;margin-bottom:10px;border:1px solid var(--line);border-radius:12px">
            <strong>${esc(item.note || item.cat || 'Deleted transaction')}</strong>
            <small style="display:block;margin:5px 0 9px">This deletion conflicts with a newer cloud version. Choose whether to keep the deletion or restore the cloud version.</small>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="lnk" data-conflict-local="${esc(item.id)}">Keep deletion</button>
              <button type="button" class="lnk" data-conflict-cloud="${esc(item.id)}">Restore cloud version</button>
            </div>
          </div>
        `).join('')}
      </section>
    `;
  }

  $('#v-hist').innerHTML = html;
}

/* ---------- event listeners ---------- */

let initialized = false;

export function setupHistory() {
  if (initialized) return;

  initialized = true;

  $('#v-hist').addEventListener('click', async event => {
    if (event.target.closest('#applyHistoryFilters')) {
      const from = $('#historyFrom').value;
      const to = $('#historyTo').value;
      if (from && to && from > to) {
        toast('The start date must be before the end date.');
        return;
      }
      historyFilters = {
        search: $('#historySearch').value,
        type: $('#historyType').value,
        category: $('#historyCategory').value,
        from,
        to
      };
      state.histLimit = 150;
      renderHist();
      return;
    }
    if (event.target.closest('#clearHistoryFilters')) {
      historyFilters = { ...DEFAULT_HISTORY_FILTERS };
      state.histLimit = 150;
      renderHist();
      return;
    }

    const repayButton = event.target.closest('[data-repay]');
    if (repayButton) {
      startDebtRepayment(repayButton.dataset.repay);
      return;
    }

    const keepLocal = event.target.closest('[data-conflict-local]');
    const useCloud = event.target.closest('[data-conflict-cloud]');

    if (keepLocal || useCloud) {
      const id = (keepLocal || useCloud).dataset.conflictLocal
        || (keepLocal || useCloud).dataset.conflictCloud;
      const choice = keepLocal ? 'keep-local' : 'use-cloud';
      const result = await ask(
        choice === 'keep-local' ? 'Keep this device version?' : 'Use the cloud version?',
        choice === 'keep-local'
          ? 'Your local edit will be submitted against the latest cloud revision. If another edit happens first, it will be flagged again.'
          : 'The saved cloud version will replace this device version. This choice cannot be undone from the conflict prompt.',
        [
          CANCEL,
          { label: choice === 'keep-local' ? 'Keep local edit' : 'Use cloud version', v: true }
        ]
      );
      if (result !== true) return;
      try {
        await resolveConflict(id, choice);
        toast('Conflict resolved');
      } catch (error) {
        console.error('Transaction conflict resolution failed:', error);
        toast(error.message || 'Could not resolve this conflict');
      }
      return;
    }

    const transaction = event.target.closest('.tx');

    if (transaction) {
      editTransaction(transaction.dataset.id);
      return;
    }

    if (event.target.closest('#more')) {
      state.histLimit += 150;
      renderHist();
    }
  });
}
