
'use strict';

import { $, esc, setNotifier } from './core.js';

/* ---------- screen registry ---------- */

const SCREENS = [
  'setup',
  'signIn',
  'passwordReset',
  'recovery',
  'verification',
  'profileSetup',
  'lock',
  'main'
];

/* ---------- toast notifications ---------- */

let toastTimer;

export function toast(message) {
  const element = $('#toast');

  if (!element) {
    console.warn('Toast element is unavailable:', message);
    return;
  }

  element.textContent = String(message);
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
  if (!element) return;

  element.classList.remove('shake');

  void element.offsetWidth;

  element.classList.add('shake');
}

/* ---------- screen switching ---------- */

export function show(id) {
  if (!SCREENS.includes(id)) {
    console.error(`Unknown ExpenseTracker screen: ${id}`);
    return false;
  }

  const target = $('#' + id);

  if (!target) {
    console.error(`ExpenseTracker screen not found: #${id}`);
    return false;
  }

  const activeElement = document.activeElement;

  /* Reveal the destination before moving focus into it. */

  target.hidden = false;
  target.inert = false;
  target.classList.add('on');
  target.setAttribute('aria-hidden', 'false');

  /*
   * If focus is currently inside a screen that will be hidden,
   * move it to the destination screen first.
   */

  const focusIsInsideInactiveScreen = SCREENS.some(screenId => {
    if (screenId === id) return false;

    const screen = $('#' + screenId);

    return screen && screen.contains(activeElement);
  });

  if (focusIsInsideInactiveScreen) {
    if (!target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }

    target.focus({ preventScroll: true });
  }

  /* Hide and disable all other screens. */

  for (const screenId of SCREENS) {
    if (screenId === id) continue;

    const element = $('#' + screenId);

    if (!element) continue;

    element.classList.remove('on');
    element.inert = true;
    element.setAttribute('aria-hidden', 'true');
    element.hidden = true;
  }

  return true;
}

/* ---------- confirmation dialogs ---------- */

export function ask(title, message, buttons) {
  return new Promise(resolve => {
    const sheet = $('#sheet');

    if (!sheet) {
      resolve(null);
      return;
    }

    let settled = false;

    function finish(value) {
      if (settled) return;

      settled = true;
      sheet.classList.remove('on');
      sheet.onclick = null;
      sheet.innerHTML = '';

      resolve(value);
    }

    sheet.innerHTML = `
      <div class="sh" role="dialog" aria-modal="true">
        <div class="sh-t">${esc(title)}</div>
        <div class="sh-m">${esc(message)}</div>

        ${buttons.map((button, index) => `
          <button
            type="button"
            class="sh-b ${esc(button.cls || '')}"
            data-i="${index}"
          >
            ${esc(button.label)}
          </button>
        `).join('')}
      </div>
    `;

    sheet.classList.add('on');

    sheet.onclick = event => {
      const button = event.target.closest('[data-i]');

      if (button && sheet.contains(button)) {
        const index = Number(button.dataset.i);

        if (Number.isInteger(index) && buttons[index]) {
          finish(buttons[index].v);
        }
      } else if (event.target === sheet) {
        finish(null);
      }
    };
  });
}

/* ---------- standard dialog action ---------- */

export const CANCEL = {
  label: 'Cancel',
  v: null,
  cls: 'bold'
};
