
'use strict';

import {
  $,
  K,
  state,
  saveAuth,
  savePrefs
} from './core.js';

import {
  b64,
  rnd,
  hashPin,
  bioRegister,
  bioAuth,
  hasSecureCrypto
} from './crypto.js';

import {
  toast,
  wiggle,
  show,
  ask,
  CANCEL
} from './ui.js';

import {
  resetApplicationData
} from './storage/reset.js';

/* ---------- integration callbacks ---------- */

let resetMainForm = () => {};
let navigateToAdd = () => {};

export function configureAuth({ resetForm, showTab }) {
  resetMainForm = resetForm;
  navigateToAdd = () => showTab('add');
}

/* ---------- initialization ---------- */

let pinInitialized = false;

/* ---------- profile validation ---------- */

function validName(value) {
  return typeof value === 'string'
    && value.trim().length >= 1
    && value.trim().length <= 80;
}

/* ---------- PIN interface ---------- */

function updateDots() {
  [...$('#dots').children].forEach((dot, index) => {
    dot.classList.toggle('f', index < state.pinBuf.length);
  });
}

function setPinMode(on) {
  $('#pinArea').hidden = !on;
  $('#bioBtn').hidden = !state.auth?.bio || on;
  $('#modeBtn').hidden = !state.auth?.bio;

  $('#modeBtn').textContent = on
    ? 'Use Touch ID / Face ID'
    : 'Use PIN';
}

/* ---------- lockout ---------- */

function checkLockout() {
  clearInterval(state.cdTimer);

  const tick = () => {
    const left = Math.ceil(
      (state.prefs.lockUntil - Date.now()) / 1000
    );

    if (left > 0) {
      $('#lkMsg').textContent =
        `Too many attempts. Try again in ${left}s`;

      return true;
    }

    if ($('#lkMsg').textContent.startsWith('Too many')) {
      $('#lkMsg').textContent = '';
    }

    return false;
  };

  if (tick()) {
    state.cdTimer = setInterval(() => {
      if (!tick()) clearInterval(state.cdTimer);
    }, 1000);
  }
}

/* ---------- lock and unlock ---------- */

export function showLock() {
  state.pinBuf = '';

  updateDots();

  $('#lkMsg').textContent = '';
  $('#lkEmail').textContent =
    `Welcome back, ${state.auth.name.trim()}`;

  $('#bioBtn').hidden = !state.auth.bio;

  setPinMode(!state.auth.bio);

  show('lock');
  checkLockout();
}

export function unlock() {
  state.unlocked = true;

  try {
    navigator.storage
      && navigator.storage.persist
      && navigator.storage.persist();
  } catch {}

  show('main');

  resetMainForm();
  navigateToAdd();
}

export function lockApp() {
  if (!state.unlocked) return;

  state.unlocked = false;

  $('#sheet').classList.remove('on');
  $('#note').blur();

  showLock();
}

/* ---------- PIN verification ---------- */

async function tryPin() {
  if (
    state.busy
    || state.prefs.lockUntil > Date.now()
  ) {
    return checkLockout();
  }

  state.busy = true;

  const submittedPin = state.pinBuf;

  state.pinBuf = '';

  updateDots();

  try {
    const hash = await hashPin(
      submittedPin,
      state.auth.salt
    );

    if (hash === state.auth.hash) {
      state.prefs.fails = 0;
      state.prefs.lockUntil = 0;

      savePrefs();

      unlock();
    } else {
      state.prefs.fails++;

      if (state.prefs.fails % 5 === 0) {
        state.prefs.lockUntil = Date.now()
          + Math.min(
            30000 * Math.pow(2, state.prefs.fails / 5 - 1),
            900000
          );
      }

      savePrefs();

      wiggle($('#dots'));

      if (state.prefs.lockUntil > Date.now()) {
        checkLockout();
      } else {
        $('#lkMsg').textContent =
          `Wrong PIN · ${5 - state.prefs.fails % 5} tries left`;
      }
    }
  } catch (error) {
    $('#lkMsg').textContent =
      error.message || 'PIN verification failed. Please reload and try again.';
  } finally {
    state.busy = false;
  }
}

/* ---------- keypad ---------- */

function buildPad(element, keys) {
  element.innerHTML = keys.map(key => {
    return key === ''
      ? '<span></span>'
      : `<button data-k="${key}">${key === 'b' ? '⌫' : key}</button>`;
  }).join('');
}

/* ---------- complete application reset ---------- */

async function wipe() {
  try {
    await resetApplicationData();
  } catch (error) {
    console.error('Forgot PIN reset failed:', error);

    toast(
      error.message || 'Could not reset application data'
    );
  }
}

/* ---------- account setup ---------- */

export function setupAuth() {
  if (pinInitialized) return;

  pinInitialized = true;

  $('#setupForm').addEventListener('input', event => {
    if (event.target.type === 'password') {
      event.target.value = event.target.value.replace(/\D/g, '');
    }
  });

  /* ---------- new account creation ---------- */

  $('#setupForm').addEventListener('submit', async event => {
    event.preventDefault();

    const name = $('#suName').value.trim();
    const email = $('#suEmail').value.trim();
    const pin1 = $('#suPin').value;
    const pin2 = $('#suPin2').value;
    const message = $('#suMsg');

    message.textContent = '';

    if (!validName(name)) {
      $('#suName').focus();
      return message.textContent = 'Enter your full name';
    }

    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return message.textContent = 'Enter a valid email';
    }

    if (!/^\d{4}$/.test(pin1)) {
      return message.textContent = 'PIN must be exactly 4 digits';
    }

    if (pin1 !== pin2) {
      return message.textContent = 'PINs do not match';
    }

    if (!hasSecureCrypto()) {
      return message.textContent =
        'Secure PIN protection requires HTTPS or localhost.';
    }

    try {
      let bio = null;
      let note = '';

      if ($('#suBio').checked && state.bioAvail) {
        try {
          bio = await bioRegister(email);
        } catch {
          note = 'Face ID / Touch ID not enabled – you can retry in Settings.';
        }
      }

      const salt = b64(rnd(16));
      const hash = await hashPin(pin1, salt);

      const previousAuth = state.auth;

      state.auth = {
        name,
        email,
        salt,
        hash
      };

      if (bio) state.auth.bio = bio;

      if (!saveAuth()) {
        state.auth = previousAuth;
        return;
      }

      if (note) toast(note);

      unlock();
    } catch (error) {
      message.textContent =
        error.message || 'Could not create secure PIN protection. Please try again.';
    }
  });

  /* ---------- existing account profile completion ---------- */

  $('#profileSetupForm').addEventListener('submit', event => {
    event.preventDefault();

    const name = $('#profileSetupName').value.trim();
    const message = $('#profileSetupMsg');

    message.textContent = '';

    if (!validName(name)) {
      message.textContent = 'Enter your full name';
      $('#profileSetupName').focus();
      return;
    }

    const previousAuth = { ...state.auth };

    state.auth = {
      ...state.auth,
      name
    };

    if (!saveAuth()) {
      state.auth = previousAuth;
      message.textContent = 'Could not save your profile. Please try again.';
      return;
    }

    showLock();
  });

  /* ---------- PIN keypad ---------- */

  buildPad(
    $('#lkPad'),
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'b']
  );

  $('#lkPad').addEventListener('click', event => {
    const key = event.target.closest('[data-k]')?.dataset.k;

    if (!key || state.busy) return;

    if (key === 'b') {
      state.pinBuf = state.pinBuf.slice(0, -1);
    } else if (state.pinBuf.length < 4) {
      state.pinBuf += key;
    }

    updateDots();

    if (state.pinBuf.length === 4) {
      tryPin();
    }
  });

  /* ---------- biometric unlock ---------- */

  $('#bioBtn').addEventListener('click', async () => {
    $('#lkMsg').textContent = '';

    try {
      await bioAuth();

      state.prefs.fails = 0;
      state.prefs.lockUntil = 0;

      savePrefs();

      unlock();
    } catch {
      $('#lkMsg').textContent =
        'Biometric unlock failed – use your PIN instead.';

      setPinMode(true);
    }
  });

  $('#modeBtn').addEventListener('click', () => {
    setPinMode($('#pinArea').hidden);

    $('#lkMsg').textContent = '';

    checkLockout();
  });

  /* ---------- forgotten PIN ---------- */

  $('#forgot').addEventListener('click', async () => {
    const result = await ask(
      'Reset the app?',
      'This permanently deletes all local transactions, deleted records, account credentials, preferences, encryption keys, recovery material and synchronization metadata. Only an exported backup can restore your transaction history. This cannot be undone.',
      [
        {
          label: 'Erase everything & reset',
          v: 1,
          cls: 'red'
        },
        CANCEL
      ]
    );

    if (result === 1) {
      await wipe();
    }
  });
}

/* ---------- automatic locking ---------- */

export function setupAutoLock() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      state.hiddenAt = Date.now();
      return;
    }

    if (
      state.unlocked
      && state.hiddenAt
      && Date.now() > state.noLockUntil
      && state.prefs.autolock >= 0
      && Date.now() - state.hiddenAt >= state.prefs.autolock * 1000
    ) {
      lockApp();
    }

    state.hiddenAt = 0;
  });
}

/* ---------- account initialization ---------- */

export function initializeAccount() {
  const legacyAccount = (
    state.auth
    && typeof state.auth.hash === 'string'
    && /^f\d{1,10}$/.test(state.auth.hash)
  );

  if (legacyAccount) {
    const previousEmail = state.auth.email || '';

    localStorage.removeItem(K.auth);

    state.auth = null;

    $('#suEmail').value = previousEmail;

    $('#suMsg').textContent =
      'Security update: please create a new PIN. Your transactions and settings are preserved.';
  }

  if (!state.auth || !state.auth.hash) {
    show('setup');
    return;
  }

  /* Existing accounts must complete their profile first. */

  if (!validName(state.auth.name)) {
    $('#profileSetupName').value = '';
    $('#profileSetupMsg').textContent = '';

    show('profileSetup');
    return;
  }

  showLock();
}

/* ---------- change PIN dialog ---------- */

export async function changePin() {
  if (!state.auth?.salt || !state.auth?.hash) {
    toast('Account security information is unavailable');
    return;
  }

  const dialog = document.createElement('dialog');

  dialog.style.cssText = `
    width: min(90%, 360px);
    max-width: 360px;
    padding: 24px;
    border: 1px solid #333;
    border-radius: 16px;
    background: #111;
    color: #fff;
  `;

  dialog.innerHTML = `
    <form id="pinChangeForm">
      <h3 style="margin:0 0 18px">Change PIN</h3>

      <label for="oldPin">Current PIN</label>
      <input
        id="oldPin"
        type="password"
        inputmode="numeric"
        maxlength="4"
        pattern="[0-9]{4}"
        autocomplete="current-password"
        required
        style="display:block;width:100%;box-sizing:border-box;margin:8px 0 16px;padding:12px;border-radius:8px"
      >

      <label for="newPin">New PIN</label>
      <input
        id="newPin"
        type="password"
        inputmode="numeric"
        maxlength="4"
        pattern="[0-9]{4}"
        autocomplete="new-password"
        required
        style="display:block;width:100%;box-sizing:border-box;margin:8px 0 16px;padding:12px;border-radius:8px"
      >

      <label for="confirmPin">Confirm new PIN</label>
      <input
        id="confirmPin"
        type="password"
        inputmode="numeric"
        maxlength="4"
        pattern="[0-9]{4}"
        autocomplete="new-password"
        required
        style="display:block;width:100%;box-sizing:border-box;margin:8px 0 12px;padding:12px;border-radius:8px"
      >

      <p id="pinChangeError" role="alert"
        style="color:#ff7777;font-size:13px;min-height:18px">
      </p>

      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:12px">
        <button type="button" id="cancelPinChange">Cancel</button>
        <button type="submit">Update PIN</button>
      </div>
    </form>
  `;

  document.body.appendChild(dialog);

  const form = dialog.querySelector('#pinChangeForm');
  const oldInput = dialog.querySelector('#oldPin');
  const newInput = dialog.querySelector('#newPin');
  const confirmInput = dialog.querySelector('#confirmPin');
  const errorMessage = dialog.querySelector('#pinChangeError');

  [oldInput, newInput, confirmInput].forEach(input => {
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 4);
    });
  });

  const pinValuesPromise = new Promise(resolve => {
    let result = null;

    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    }, { once: true });

    dialog.querySelector('#cancelPinChange')
      .addEventListener('click', () => dialog.close());

    form.addEventListener('submit', event => {
      event.preventDefault();

      const oldPin = oldInput.value;
      const newPin = newInput.value;
      const confirmPin = confirmInput.value;

      if (!/^\d{4}$/.test(oldPin)) {
        errorMessage.textContent = 'Enter your current 4-digit PIN';
        return;
      }

      if (!/^\d{4}$/.test(newPin)) {
        errorMessage.textContent = 'New PIN must be 4 digits';
        return;
      }

      if (newPin !== confirmPin) {
        errorMessage.textContent = 'New PINs do not match';
        return;
      }

      if (oldPin === newPin) {
        errorMessage.textContent = 'New PIN must differ from current PIN';
        return;
      }

      result = { oldPin, newPin };
      dialog.close();
    });
  });

  dialog.showModal();

  const pinValues = await pinValuesPromise;

  if (!pinValues) return;

  try {
    const currentHash = await hashPin(
      pinValues.oldPin,
      state.auth.salt
    );

    if (currentHash !== state.auth.hash) {
      toast('Current PIN is wrong');
      return;
    }

    const previousAuth = { ...state.auth };
    const salt = b64(rnd(16));
    const hash = await hashPin(pinValues.newPin, salt);

    state.auth = {
      ...state.auth,
      salt,
      hash
    };

    if (!saveAuth()) {
      state.auth = previousAuth;
      toast('Could not save new PIN');
      return;
    }

    toast('PIN changed successfully');
    return true;

  } catch (error) {
    toast(
      error.message || 'Could not update PIN. Please try again.'
    );
  }
}
