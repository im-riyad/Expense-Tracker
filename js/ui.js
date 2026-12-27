
'use strict';

import { $, esc, setNotifier } from './core.js';

/* ---------- toast notifications ---------- */

let toastTimer;

export function toast(message) {
  const element = $('#toast');

  element.textContent = message;
  element.classList.add('on');

  clearTimeout(toastTimer);

  toastTimer = setTimeout(() => {
    element.classList.remove('on');
  }, 2400);
}

/* Connect storage errors to toast notifications */
setNotifier(toast);

/* ---------- animations ---------- */

export function wiggle(element) {
  element.classList.remove('shake');

  void element.offsetWidth;

  element.classList.add('shake');
}

/* ---------- screen switching ---------- */

export function show(id) {
  ['setup', 'lock', 'main'].forEach(screen => {
    $('#' + screen).classList.toggle('on', screen === id);
  });
}

/* ---------- confirmation dialogs ---------- */

export function ask(title, message, buttons) {
  return new Promise(resolve => {
    const sheet = $('#sheet');

    sheet.innerHTML = `
      <div class="sh">
        <div class="sh-t">${esc(title)}</div>
        <div class="sh-m">${esc(message)}</div>
        ${buttons.map((button, index) => `
          <button class="sh-b ${button.cls || ''}" data-i="${index}">
            ${esc(button.label)}
          </button>
        `).join('')}
      </div>
    `;

    sheet.classList.add('on');

    sheet.onclick = event => {
      const button = event.target.closest('[data-i]');

      if (button) {
        sheet.classList.remove('on');
        resolve(buttons[button.dataset.i].v);
      } else if (event.target === sheet) {
        sheet.classList.remove('on');
        resolve(null);
      }
    };
  });
}

export const CANCEL = {
  label: 'Cancel',
  v: null,
  cls: 'bold'
};
