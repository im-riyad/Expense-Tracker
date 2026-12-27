
'use strict';

import {
  $,
  CAT_IC,
  state,
  esc,
  today,
  dstr,
  parseD,
  money
} from './core.js';

/* ---------- connected transaction functions ---------- */

let getSummaryHTML = () => '';
let editTransaction = () => {};

export function configureHistory({
  sumHTML,
  startEdit
}) {
  getSummaryHTML = sumHTML;
  editTransaction = startEdit;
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

/* ---------- history rendering ---------- */

export function renderHist() {
  let html = getSummaryHTML(true);

  if (!state.items.length) {
    $('#v-hist').innerHTML = html
      + '<div class="empty-s">No transactions yet.<br>Add your first one from the Add tab.</div>';

    return;
  }

  const list = [...state.items].sort((a, b) => {
    return b.date.localeCompare(a.date) || b.ts - a.ts;
  });

  const shown = list.slice(0, state.histLimit);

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

    buffer += `
      <button class="tx" data-id="${esc(item.id)}">
        <span class="ic">
          ${CAT_IC[item.cat] || '✨'}
        </span>

        <span class="mid">
          <b>${esc(item.note || item.cat)}</b>
          <small>
            ${esc(item.cat)} · ${esc(item.method)}
          </small>
        </span>

        <span class="a ${item.type}">
          ${item.type === 'income' ? '+' : '−'}${money(item.amount)}
        </span>
      </button>
    `;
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

  $('#v-hist').innerHTML = html;
}

/* ---------- event listeners ---------- */

let initialized = false;

export function setupHistory() {
  if (initialized) return;

  initialized = true;

  $('#v-hist').addEventListener('click', event => {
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
