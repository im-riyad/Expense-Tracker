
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

import { toast, ask, CANCEL } from './ui.js';

/* ---------- connected transaction functions ---------- */

let getSummaryHTML = () => '';
let editTransaction = () => {};
let resolveConflict = async () => {};

export function configureHistory({
  sumHTML,
  startEdit,
  onResolveConflict
}) {
  getSummaryHTML = sumHTML;
  editTransaction = startEdit;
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

/* ---------- history rendering ---------- */

export function renderHist() {
  let html = getSummaryHTML(true);

  if (!state.items.length) {
    $('#v-hist').innerHTML = html
      + '<div class="empty-s">No transactions yet.<br>Add your first one from the Add tab.</div>';

    return;
  }

  const list = [...state.items].filter(item => item.deletedAt == null).sort((a, b) => {
    return b.date.localeCompare(a.date) || b.ts - a.ts;
  });

  const deletedConflicts = state.items.filter(item => item.deletedAt != null && item.syncConflict);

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
