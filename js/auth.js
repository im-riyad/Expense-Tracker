'use strict';

import {
  $,
  state,
  saveAuth,
  savePrefs
} from './core.js';

import {
  b64,
  rnd,
  hashPin,
  hasSecureCrypto
} from './crypto.js';

import {
  initializeDataKey,
  unlockDataKey,
  clearActiveDataKey,
  changeDataKeyPin,
  hasLocalDataKey,
  createRecoveryEnvelope,
  restoreDataKeyFromRecovery,
  unlockDataKeyWithBiometric
} from './key-manager.js';

import {
  STORES,
  openDatabase,
  requestToPromise,
  transactionDone
} from './storage/database.js';

import {
  getAllByIndex
} from './storage/repositories.js';

import {
  getLocalUserId,
  initializeTransactionStore
} from './storage/transaction-store.js';

import { syncTransactions } from './storage/cloud-sync.js';
import { recordSecurityEvent } from './monitoring.js';
import { resetApplicationData } from './storage/reset.js';

import {
  toast,
  wiggle,
  show,
  ask,
  CANCEL
} from './ui.js';

import {
  signUp,
  signIn,
  getSession,
  getCurrentUser,
  isEmailVerified,
  resendVerification,
  uploadRecoveryEnvelope,
  hasRecoveryEnvelope,
  requestRecoveryChallenge,
  sendRecoveryEmailLink,
  cancelRecoveryChallenge,
  redeemRecoveryChallenge,
  getAccountProfile,
  ensureAccountProfile,
  requestCloudPasswordReset,
  completeCloudPasswordReset,
  signOut as cloudSignOut,
  onAuthStateChange,
  wasCloudAccountDeleted
} from './cloud-auth.js';

/* ---------- constants ---------- */

const PENDING_SETUP_KEY = 'xt_pending_setup';
const MIN_PASSWORD_LENGTH = 8;
const RECOVERY_PUBLIC_KEY = 'MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAvZaMhu8rD7m0elWJduwk0gWe5lRpM0oNKK4J6+9rSe+l6o3okNGGw3ce6jeeCjcnOvY5Zq0JP7FGsu9bSCTIWl4kWPaQBXlaDBlqMweVIi0XTuW+M7htH3F1dvGmiUHXi48YSyFe0S0fhyfEw+fjg6TvHvgFBF0fXLj5TGAZa177LurSKyaULWdBw4PFmwsVtNNHM88X8QtQLbU4N9LG0WTHAB4eFZ1NG5Nxey3CAC5nRONqSJOeBMAPR52qyP2lfpdK9qPMaOFcPY8ddcPUSOhOcxTLa02fxb++0Dy49OXHagRqVRZta2ZzrfYaIGQR9Ms1G2y57jg5lWjEyKSb3wOtb51/pDSqu4g2HH9p8yU/SPZfaHAJH1uv9LBw2/hJ2QcN5bv8/BDLTXXH9M9yQxJ21lZkBQaCAm5nuzhdtmFOjohotyYLSZd881K9Vvv29m/Y0toMAlnY3+SZ3Q4RYRt9Eflph9BaIIXW/EfYBqQKFwmHClQT3N11RFn0zrqlAgMBAAE=';
const RECOVERY_KEY_ID = 'expense-tracker-recovery-rsa3072-v1';

/* ---------- integration callbacks ---------- */

let resetMainForm = () => {};
let navigateToAdd = () => {};

export function configureAuth({ resetForm, showTab }) {
  resetMainForm = resetForm;
  navigateToAdd = () => showTab('add');
}

/* ---------- internal state ---------- */

let pinInitialized = false;
let pendingEmail = '';
let pendingRecoveryChallenge = new URL(window.location.href).searchParams.get('recovery_challenge');
let pendingPasswordRecovery = new URL(window.location.href).searchParams.get('password_recovery') === '1';
let passwordRecoveryAuthorized = false;
let passwordRecoveryEventPromise = null;
let resolvePasswordRecoveryEvent = null;
let authSubscription = null;

/* ---------- helpers ---------- */

function validName(value) {
  return typeof value === 'string'
    && value.trim().length >= 1
    && value.trim().length <= 80;
}

function validEmail(value) {
  return /^\S+@\S+\.\S+$/.test(
    String(value || '').trim()
  );
}

function validPin(value, length) {
  return (
    [4, 6].includes(Number(length))
    && new RegExp(`^\\d{${length}}$`).test(
      String(value || '')
    )
  );
}

function getPinLength() {
  return Number(state.auth?.pinLength) === 6 ? 6 : 4;
}

function setMessage(selector, message) {
  const element = $(selector);

  if (element) {
    element.textContent = message || '';
  }
}

function readPendingSetup() {
  try {
    const raw = localStorage.getItem(PENDING_SETUP_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function savePendingSetup(data) {
  try {
    localStorage.setItem(
      PENDING_SETUP_KEY,
      JSON.stringify(data)
    );

    return true;
  } catch {
    return false;
  }
}

function clearPendingSetup() {
  try {
    localStorage.removeItem(PENDING_SETUP_KEY);
  } catch {}
}


/*
 * Permanently discard a legacy/test account on this device.
 * This is called only after cloud identity checks prove that
 * the account is unverified or lacks the required recovery
 * envelope. All app-owned IndexedDB stores and local keys
 * are cleared atomically before the app returns to registration.
 */
async function discardLegacyAccount(reason) {
  const storeNames = Object.values(STORES);
  const db = await openDatabase();

  for (const storeName of storeNames) {
    if (!db.objectStoreNames.contains(storeName)) {
      throw new Error(`Required database store is missing: ${storeName}`);
    }
  }

  const transaction = db.transaction(storeNames, 'readwrite');
  const completion = transactionDone(transaction);

  for (const storeName of storeNames) {
    transaction.objectStore(storeName).clear();
  }

  await completion;

  for (const key of [
    'xt_auth',
    'xt_data',
    'xt_prefs',
    PENDING_SETUP_KEY
  ]) {
    localStorage.removeItem(key);
  }

  localStorage.setItem('xt_force_registration', '1');

  state.auth = null;
  state.items = [];
  state.encryptionKey = null;
  state.unlocked = false;
  clearActiveDataKey();

  console.warn('Legacy ExpenseTracker account discarded:', reason);

  window.location.reload();
}

/* ---------- local data verification ---------- */

async function hasExistingLocalData() {
  if (
    state.auth
    || (Array.isArray(state.items) && state.items.length > 0)
  ) {
    return true;
  }

  const userId = await getLocalUserId();

  if (typeof userId !== 'string' || !userId) {
    throw new Error(
      'Local account identity is invalid. Registration cannot continue.'
    );
  }

  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.TRANSACTIONS,
    'readonly'
  );

  const completion = transactionDone(transaction);

  let records;

  try {
    records = await requestToPromise(
      transaction
        .objectStore(STORES.TRANSACTIONS)
        .getAll()
    );

    await completion;
  } catch (error) {
    await completion.catch(() => {});
    throw error;
  }

  if (!Array.isArray(records)) {
    throw new Error(
      'Could not verify existing financial records.'
    );
  }

  for (const record of records) {
    if (
      !record
      || typeof record !== 'object'
      || typeof record.id !== 'string'
      || !record.id
      || typeof record.userId !== 'string'
      || !record.userId
    ) {
      return true;
    }

    if (record.userId !== userId) {
      return true;
    }
  }

  return records.length > 0;
}

function isLegacyPinHash() {
  return Boolean(
    state.auth?.hash
    && /^f\d{1,10}$/.test(state.auth.hash)
  );
}

/* ---------- PIN interface ---------- */

function updateDots() {
  const dots = $('#dots');

  if (!dots) return;

  const length = getPinLength();

  while (dots.children.length < length) {
    dots.appendChild(document.createElement('i'));
  }

  while (dots.children.length > length) {
    dots.lastElementChild.remove();
  }

  [...dots.children].forEach((dot, index) => {
    dot.classList.toggle(
      'f',
      index < state.pinBuf.length
    );
  });
}

function setPinMode(on) {
  const hasBio = Boolean(state.auth?.bio);

  const pinArea = $('#pinArea');
  const bioButton = $('#bioBtn');
  const modeButton = $('#modeBtn');

  if (pinArea) pinArea.hidden = !on;
  if (bioButton) bioButton.hidden = !hasBio || on;
  if (modeButton) modeButton.hidden = !hasBio;

  if (modeButton) {
    modeButton.textContent = on
      ? 'Use Touch ID / Face ID'
      : 'Use PIN';
  }
}

/* ---------- lockout ---------- */

function checkLockout() {
  clearInterval(state.cdTimer);

  const tick = () => {
    const left = Math.ceil(
      ((state.prefs.lockUntil || 0) - Date.now()) / 1000
    );

    if (left > 0) {
      setMessage(
        '#lkMsg',
        `Too many attempts. Try again in ${left}s`
      );

      return true;
    }

    const message = $('#lkMsg');

    if (message?.textContent.startsWith('Too many')) {
      message.textContent = '';
    }

    return false;
  };

  if (tick()) {
    state.cdTimer = setInterval(() => {
      if (!tick()) {
        clearInterval(state.cdTimer);
      }
    }, 1000);
  }
}

/* ---------- lock and unlock ---------- */

export function showLock() {
  state.unlocked = false;
  state.encryptionKey = null;
  state.items = [];

  clearActiveDataKey();

  if (!state.auth?.hash || isLegacyPinHash()) {
    show('signIn');
    return;
  }

  state.pinBuf = '';

  updateDots();

  setMessage('#lkMsg', '');

  const displayName =
    state.auth.displayName
    || state.auth.name
    || 'there';

  setMessage('#lkEmail', `Welcome back, ${displayName}`);

  const bioButton = $('#bioBtn');

  if (bioButton) {
    bioButton.hidden = !state.auth.bio;
  }

  setPinMode(!state.auth.bio);

  show('lock');

  checkLockout();
}

export async function unlock() {
  /*
   * Load and decrypt transactions before exposing
   * the main application.
   */
  const storage = await initializeTransactionStore(
    state.auth?.cloudUserId
  );

  state.items = storage.transactions;

  state.unlocked = true;

  try {
    if (navigator.storage?.persist) {
      navigator.storage.persist();
    }
  } catch {}

  show('main');

  resetMainForm();
  navigateToAdd();

  /*
   * Cloud synchronization runs in the background.
   * Local transactions remain available if the network
   * or cloud service is unavailable.
   */
  const cloudUserId = state.auth?.cloudUserId;

  if (cloudUserId) {
    void syncTransactions(cloudUserId)
      .then(async () => {
        if (
          !state.unlocked ||
          state.auth?.cloudUserId !== cloudUserId
        ) return;

        const refreshed = await initializeTransactionStore(cloudUserId);
        state.items = refreshed.transactions;

        document.dispatchEvent(
          new CustomEvent('expense-data-changed')
        );
      })
      .catch(error => {
        console.warn('ExpenseTracker cloud sync deferred:', error);
        if (
          state.unlocked &&
          state.auth?.cloudUserId === cloudUserId
        ) {
          toast('Saved on this device. Cloud sync will retry when connected.');
        }
      });
  }
}

export function lockApp() {
  if (!state.unlocked) return;

  state.unlocked = false;

  state.encryptionKey = null;
  state.items = [];

  clearActiveDataKey();

  $('#sheet')?.classList.remove('on');
  $('#note')?.blur();

  showLock();
}

/* ---------- PIN verification ---------- */

async function tryPin() {
  if (state.busy) return;

  if ((state.prefs.lockUntil || 0) > Date.now()) {
    state.pinBuf = '';
    updateDots();
    return checkLockout();
  }

  if (!state.auth?.salt || !state.auth?.hash) {
    setMessage(
      '#lkMsg',
      'Local security information is unavailable.'
    );

    return;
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

    if (hash !== state.auth.hash) {
      state.prefs.fails = (Number(state.prefs.fails) || 0) + 1;

      const failedAttempts = state.prefs.fails;
      let lockDuration = 0;

      if (failedAttempts === 5) {
        lockDuration = 30_000;
      } else if (failedAttempts > 5 && (failedAttempts - 5) % 10 === 0) {
        lockDuration = ((failedAttempts - 5) / 10) * 60_000;
      }

      if (lockDuration > 0) {
        state.prefs.lockUntil = Date.now() + lockDuration;
      }

      savePrefs();
      void recordSecurityEvent('pin_failed', 'device_pin');
      wiggle($('#dots'));

      if (lockDuration > 0) {
        void recordSecurityEvent('pin_lockout_started', 'device_pin');
        checkLockout();
      } else {
        setMessage('#lkMsg', 'Incorrect PIN.');
      }

      return;
    }

    /*
     * Correct PIN: inspect records before deciding
     * whether a new encryption key can be created.
     */
    const userId = await getLocalUserId();

    const records = await getAllByIndex(
      STORES.TRANSACTIONS,
      'userId',
      userId
    );

    const keyExists = await hasLocalDataKey();

    if (keyExists) {
      state.encryptionKey = await unlockDataKey(
        submittedPin
      );
    } else {
      const encryptedRecords = records.some(
        record => record.encrypted === true
      );

      if (encryptedRecords) {
        throw new Error(
          'Encrypted financial records exist, but their local encryption key is missing. Recovery is required. Do not reset this application or clear browser data.'
        );
      }

      /*
       * Existing plaintext records can be migrated
       * after PIN verification.
       */
      await initializeDataKey(submittedPin);
    }

    state.prefs.fails = 0;
    state.prefs.lockUntil = 0;

    savePrefs();
    void recordSecurityEvent('pin_unlocked', 'device_pin');

    /*
     * Existing verified accounts can create their first
     * cloud recovery envelope after a successful local PIN
     * unlock. This never changes the local DEK or transactions.
     */
    if (state.auth?.cloudUserId) {
      try {
        await ensureRecoveryEnvelopeForCurrentAccount(submittedPin);
      } catch (recoveryError) {
        if (!isNetworkUnavailableError(recoveryError)) {
          setMessage(
            '#lkMsg',
            'Your local data is safe, but cloud recovery setup could not be completed: '
              + (recoveryError?.message || 'Please try again later.')
          );
        }
      }
    }

    /*
     * This loads encrypted transactions and migrates
     * any remaining plaintext records.
     */
    await unlock();

  } catch (error) {
    state.encryptionKey = null;
    state.items = [];

    clearActiveDataKey();

    setMessage(
      '#lkMsg',
      error.message || 'PIN verification failed.'
    );

  } finally {
    state.busy = false;
  }
}

/* ---------- keypad ---------- */

function buildPad(element, keys) {
  if (!element) return;

  element.innerHTML = keys.map(key => {
    return key === ''
      ? '<span></span>'
      : `<button type="button" data-k="${key}">${key === 'b' ? '⌫' : key}</button>`;
  }).join('');
}

/* ---------- secure in-app PIN keypad prompt ---------- */

export function requestPinWithKeypad({
  pinLength = 4,
  verify
} = {}) {
  const length = Number(pinLength) === 6 ? 6 : 4;
  if (typeof verify !== 'function') {
    throw new Error('PIN verification is unavailable.');
  }

  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'securePinTitle');
    dialog.style.cssText = [
      'width:min(calc(100% - 40px),340px)',
      'max-width:340px',
      'padding:24px 20px',
      'border:1px solid var(--sep)',
      'border-radius:20px',
      'background:var(--card)',
      'color:var(--text)',
      'box-shadow:0 20px 60px rgba(0,0,0,.28)'
    ].join(';');

    dialog.innerHTML = `
      <div style="text-align:center">
        <h3 id="securePinTitle" style="margin:0 0 8px;font-size:19px">
          Verify your device PIN
        </h3>
        <p style="margin:0 0 20px;color:var(--muted);font-size:13px">
          Enter your current ${length}-digit PIN to continue.
        </p>
        <div class="dots" id="securePinDots"
          style="justify-content:center;gap:15px;margin:0 0 18px">
          ${Array.from({ length }, () => '<i></i>').join('')}
        </div>
        <div class="msg" id="securePinError" role="alert"
          style="min-height:22px;margin-bottom:12px"></div>
        <div class="pad lkpad" id="securePinPad" style="margin:0 auto"></div>
        <button type="button" class="link" id="securePinCancel"
          style="margin-top:18px">Cancel</button>
      </div>
    `;

    const pad = dialog.querySelector('#securePinPad');
    const dots = [...dialog.querySelectorAll('#securePinDots i')];
    const error = dialog.querySelector('#securePinError');
    const keys = ['1','2','3','4','5','6','7','8','9','','0','b'];
    pad.innerHTML = keys.map(key => key === ''
      ? '<span aria-hidden="true"></span>'
      : `<button type="button" data-k="${key}" aria-label="${key === 'b' ? 'Delete last digit' : key}">${key === 'b' ? '⌫' : key}</button>`
    ).join('');

    let value = '';
    let checking = false;
    let settled = false;
    let lockTimer = null;

    const update = () => {
      dots.forEach((dot, index) => dot.classList.toggle('f', index < value.length));
    };

    const setPadDisabled = disabled => {
      pad.querySelectorAll('button').forEach(button => button.disabled = disabled);
    };

    const finish = result => {
      if (settled) return;
      settled = true;
      clearInterval(lockTimer);
      dialog.close();
      resolve(result);
    };

    const applyLockout = () => {
      clearInterval(lockTimer);
      const tick = () => {
        const seconds = Math.ceil(((state.prefs.lockUntil || 0) - Date.now()) / 1000);
        if (seconds > 0) {
          setPadDisabled(true);
          error.textContent = `Too many attempts. Try again in ${seconds}s`;
          return;
        }
        clearInterval(lockTimer);
        state.prefs.lockUntil = 0;
        savePrefs();
        setPadDisabled(false);
        error.textContent = '';
      };
      tick();
      if ((state.prefs.lockUntil || 0) > Date.now()) {
        lockTimer = setInterval(tick, 1000);
      }
    };

    const submit = async () => {
      if (checking || settled || (state.prefs.lockUntil || 0) > Date.now() || value.length !== length) return;
      checking = true;
      setPadDisabled(true);
      error.textContent = 'Verifying…';
      try {
        const accepted = await verify(value);
        if (accepted) {
          state.prefs.fails = 0;
          state.prefs.lockUntil = 0;
          savePrefs();
          finish(value);
          return;
        }
        state.prefs.fails = (Number(state.prefs.fails) || 0) + 1;
        const failedAttempts = state.prefs.fails;
        let lockDuration = 0;
        if (failedAttempts === 5) {
          lockDuration = 30_000;
        } else if (failedAttempts > 5 && (failedAttempts - 5) % 10 === 0) {
          lockDuration = ((failedAttempts - 5) / 10) * 60_000;
        }
        if (lockDuration > 0) state.prefs.lockUntil = Date.now() + lockDuration;
        savePrefs();
        value = '';
        update();
        if (lockDuration > 0) applyLockout();
        else {
          error.textContent = 'Incorrect PIN. Try again.';
          setPadDisabled(false);
        }
      } catch (verificationError) {
        value = '';
        update();
        error.textContent = verificationError?.message || 'PIN verification failed.';
        setPadDisabled(false);
      } finally {
        checking = false;
      }
    };

    pad.addEventListener('click', event => {
      const key = event.target.closest('[data-k]')?.dataset.k;
      if (!key || checking || settled) return;
      error.textContent = '';
      if (key === 'b') value = value.slice(0, -1);
      else if (value.length < length) value += key;
      update();
      if (value.length === length) void submit();
    });

    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') return;
      if (checking) {
        if (/^[0-9]$/.test(event.key) || event.key === 'Backspace') event.preventDefault();
        return;
      }
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        if (value.length < length) value += event.key;
      } else if (event.key === 'Backspace') {
        event.preventDefault();
        value = value.slice(0, -1);
      } else {
        return;
      }
      error.textContent = '';
      update();
      if (value.length === length) void submit();
    });

    dialog.querySelector('#securePinCancel')
      .addEventListener('click', () => finish(null));

    dialog.addEventListener('close', () => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
      dialog.remove();
    }, { once: true });

    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.focus();
    applyLockout();
  });
}

/* ---------- local credentials ---------- */

async function prepareLocalCredentials({
  accountName,
  displayName,
  email,
  pin,
  pinLength
}) {
  const salt = b64(rnd(16));
  const hash = await hashPin(pin, salt);

  return {
    name: accountName,
    accountName,
    displayName,
    email,
    salt,
    hash,
    pinLength,
    createdAt: new Date().toISOString()
  };
}

/* ---------- email verification ---------- */

function showVerification(email) {
  pendingEmail = email || '';

  setMessage('#verificationEmail', pendingEmail);

  setMessage(
    '#verificationMsg',
    'Check your inbox and follow the verification link.'
  );

  show('verification');
}

function isEmailNotConfirmedError(error) {
  return /email[_ ]not[_ ]confirmed|email not confirmed|confirm your email/i
    .test(String(error?.message || ''));
}

function isInvalidCredentialsError(error) {
  return /invalid[_ ]login[_ ]credentials|invalid login credentials/i
    .test(String(error?.message || ''));
}

function isNetworkUnavailableError(error) {
  if (navigator.onLine === false) return true;
  const message = String(error?.message || error || '');
  return /failed to fetch|fetch failed|networkerror|network request failed|load failed|err_internet_disconnected|err_network_changed|err_name_not_resolved|connection (?:is )?(?:offline|lost|closed|reset)|timed? ?out|timeout/i.test(message);
}

function showPendingRegistrationForm(pending, message) {
  $('#suName').value = pending.accountName || pending.name || '';
  $('#suDisplayName').value = pending.displayName || '';
  $('#suEmail').value = pending.email || '';
  $('#suPassword').value = '';
  $('#suPinLength').value = String(pending.pinLength || 4);
  $('#suPin').value = '';
  $('#suPin2').value = '';
  $('#suPinLength').dispatchEvent(new Event('change'));

  show('setup');
  setMessage('#suMsg', message);
}

async function completePendingSetup(user) {
  const pending = readPendingSetup();

  if (!pending) {
    return false;
  }

  if (!user || !isEmailVerified(user)) {
    throw new Error('Email verification is required.');
  }

  if (
    String(pending.email || '').toLowerCase()
    !== String(user.email || '').toLowerCase()
  ) {
    throw new Error(
      'The verified email does not match this registration.'
    );
  }

  /*
   * Verify that this pending registration belongs
   * to the same local identity that owns the DEK.
   */
  const localUserId = await getLocalUserId();

  if (
    typeof pending.localUserId !== 'string'
    || !pending.localUserId
    || pending.localUserId !== localUserId
  ) {
    throw new Error(
      'Pending registration does not match this device’s local account identity. Existing data and encryption keys have been preserved. Do not reset the application.'
    );
  }

  if (await hasExistingLocalData()) {
    throw new Error(
      'Existing local account or financial data was detected. Registration cannot replace it.'
    );
  }

  /*
   * The key store independently verifies that
   * the encryption key belongs to this local identity.
   */
  if (!(await hasLocalDataKey())) {
    throw new Error(
      'The registration encryption key is missing. Do not reset browser data. A safe registration recovery step is required.'
    );
  }

  if (!pending.recoveryEnvelope) {
    throw new Error(
      'The pending registration has no recovery envelope. Your existing key and data are preserved; do not reset the application.'
    );
  }

  await uploadRecoveryEnvelope({
    userId: user.id,
    envelope: pending.recoveryEnvelope
  });

  const cloudProfile = await ensureAccountProfile(
    user.id,
    pending.accountName || pending.name
  );

  const previousAuth = state.auth;

  state.auth = {
    ...pending,
    name: cloudProfile.accountName,
    accountName: cloudProfile.accountName,
    email: user.email,
    cloudUserId: user.id
  };

  if (!saveAuth()) {
    state.auth = previousAuth;

    throw new Error(
      'Could not save local security information.'
    );
  }

  clearPendingSetup();

  return true;
}


async function ensureRecoveryEnvelopeForCurrentAccount(pin) {
  const expectedUserId = state.auth?.cloudUserId;

  if (!expectedUserId) return false;

  const user = await getCurrentUser();

  if (
    !user
    || !isEmailVerified(user)
    || user.id !== expectedUserId
  ) {
    throw new Error('A matching verified cloud session is required to set up recovery.');
  }

  if (await hasRecoveryEnvelope(user.id)) {
    return true;
  }

  const envelope = await createRecoveryEnvelope(
    pin,
    RECOVERY_PUBLIC_KEY,
    RECOVERY_KEY_ID
  );

  await uploadRecoveryEnvelope({
    userId: user.id,
    envelope
  });

  return true;
}

async function checkVerification() {
  setMessage(
    '#verificationMsg',
    'Checking verification status...'
  );

  try {
    const user = await getCurrentUser();

    if (!user) {
      setMessage(
        '#verificationMsg',
        'No active cloud session. Sign in after verifying your email.'
      );

      return;
    }

    if (!isEmailVerified(user)) {
      setMessage(
        '#verificationMsg',
        'Your email is not verified yet. Open the verification link in your email.'
      );

      return;
    }

    if (readPendingSetup()) {
      await completePendingSetup(user);
    } else if (state.auth?.cloudUserId) {
      if (state.auth.cloudUserId !== user.id) {
        await cloudSignOut();

        setMessage(
          '#verificationMsg',
          'This device belongs to a different cloud account. Existing local data has been preserved.'
        );

        return;
      }
    }

    if (!state.auth?.hash) {
      await cloudSignOut();

      setMessage(
        '#verificationMsg',
        'Email verified. Local device setup or recovery is still required.'
      );

      return;
    }

    setMessage(
      '#verificationMsg',
      'Email verified successfully.'
    );

    showLock();

  } catch (error) {
    try {
      await cloudSignOut();
    } catch {}

    setMessage(
      '#verificationMsg',
      error.message || 'Could not check email verification.'
    );
  }
}

/* ---------- registration and sign-in ---------- */

export function setupAuth() {
  if (pinInitialized) return;

  pinInitialized = true;

  // Only a Supabase-issued password recovery event may open the reset form.
  // URL code exchange can finish asynchronously after app startup begins.
  passwordRecoveryEventPromise = new Promise(resolve => {
    resolvePasswordRecoveryEvent = resolve;
  });

  authSubscription = onAuthStateChange(event => {
    if (event === 'PASSWORD_RECOVERY') {
      // Treat the Supabase-issued recovery event as authoritative even if
      // the redirect query parameter was removed during PKCE processing.
      pendingPasswordRecovery = true;
      passwordRecoveryAuthorized = true;
      resolvePasswordRecoveryEvent?.(true);
      resolvePasswordRecoveryEvent = null;
    }
  });

  /* ---------- registration PIN length ---------- */

  const pinLengthSelect = $('#suPinLength');

  function updateRegistrationPinFields() {
    const length =
      Number(pinLengthSelect.value) === 6 ? 6 : 4;

    for (const selector of ['#suPin', '#suPin2']) {
      const input = $(selector);

      if (!input) continue;

      input.maxLength = length;
      input.placeholder = `Enter ${length}-digit PIN`;
      input.pattern = `[0-9]{${length}}`;

      input.value = input.value.slice(0, length);
    }
  }

  pinLengthSelect.addEventListener(
    'change',
    updateRegistrationPinFields
  );

  updateRegistrationPinFields();

  $('#setupForm').addEventListener('input', event => {
    if (
      event.target.id === 'suPin'
      || event.target.id === 'suPin2'
    ) {
      event.target.value =
        event.target.value.replace(/\D/g, '');
    }
  });

  /* ---------- registration ---------- */

  $('#setupForm').addEventListener('submit', async event => {
    event.preventDefault();

    if (state.busy) return;

    const accountName = $('#suName').value.trim();
    const displayName = $('#suDisplayName').value.trim();
    const email = $('#suEmail').value.trim().toLowerCase();
    const password = $('#suPassword').value;
    const passwordConfirm = $('#suPasswordConfirm').value;
    const pinLength = Number($('#suPinLength').value);
    const pin1 = $('#suPin').value;
    const pin2 = $('#suPin2').value;

    const message = $('#suMsg');

    message.textContent = '';

    if (!validName(accountName)) {
      message.textContent = 'Enter a valid account name.';
      $('#suName').focus();
      return;
    }

    if (!validName(displayName)) {
      message.textContent = 'Enter a valid display name.';
      $('#suDisplayName').focus();
      return;
    }

    if (!validEmail(email)) {
      message.textContent = 'Enter a valid email address.';
      $('#suEmail').focus();
      return;
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      message.textContent =
        `Password must contain at least ${MIN_PASSWORD_LENGTH} characters.`;

      $('#suPassword').focus();
      return;
    }

    if (password !== passwordConfirm) {
      message.textContent = 'Cloud passwords do not match.';
      $('#suPasswordConfirm').focus();
      return;
    }

    if (![4, 6].includes(pinLength)) {
      message.textContent = 'Choose a valid PIN length.';
      return;
    }

    if (!validPin(pin1, pinLength)) {
      message.textContent =
        `PIN must contain exactly ${pinLength} digits.`;

      $('#suPin').focus();
      return;
    }

    if (!validPin(pin2, pinLength)) {
      message.textContent =
        `Confirmation PIN must contain exactly ${pinLength} digits.`;

      $('#suPin2').focus();
      return;
    }

    if (pin1 !== pin2) {
      message.textContent = 'PINs do not match.';
      $('#suPin2').focus();
      return;
    }

    if (!hasSecureCrypto()) {
      message.textContent =
        'Secure registration requires HTTPS or localhost.';

      return;
    }

    state.busy = true;

    const submitButton =
      $('#setupForm').querySelector('[type="submit"]');

    submitButton.disabled = true;

    try {
      const localUserId = await getLocalUserId();

      if (
        typeof localUserId !== 'string'
        || !localUserId
      ) {
        throw new Error(
          'Local account identity is invalid. Registration cannot continue.'
        );
      }

      const pending = readPendingSetup();

      /*
       * A retry must reuse the original local credentials.
       * Never replace the pending PIN verifier while the
       * existing DEK is still wrapped by the original PIN.
       */
      if (pending) {
        if (
          pending.localUserId !== localUserId
          || String(pending.email || '').toLowerCase() !== email
          || (pending.accountName || pending.name) !== accountName
          || pending.displayName !== displayName
          || Number(pending.pinLength) !== pinLength
        ) {
          throw new Error(
            'A registration is already pending on this device. Use the same account name, display name, email, and PIN that you originally entered. Your existing key and data have been preserved.'
          );
        }

        const submittedPinHash = await hashPin(
          pin1,
          pending.salt
        );

        if (submittedPinHash !== pending.hash) {
          throw new Error(
            'This PIN does not match the pending registration. Use the original PIN so the existing encryption key remains accessible.'
          );
        }

        if (await hasExistingLocalData()) {
          throw new Error(
            'Existing financial data was detected. Pending registration cannot replace it. Your data has been preserved.'
          );
        }

        if (await hasLocalDataKey()) {
          try {
            await unlockDataKey(pin1);
          } finally {
            clearActiveDataKey();
          }
        } else {
          /*
           * The previous attempt may have saved pending
           * credentials but stopped before creating the DEK.
           * Recreate it only when no financial data exists.
           */
          await initializeDataKey(pin1);
          clearActiveDataKey();
        }

        if (!pending.recoveryEnvelope) {
          pending.recoveryEnvelope = await createRecoveryEnvelope(
            pin1,
            RECOVERY_PUBLIC_KEY,
            RECOVERY_KEY_ID
          );

          if (!savePendingSetup(pending)) {
            throw new Error(
              'Could not save the recovery envelope on this device. Registration has not continued.'
            );
          }
        }

        /*
         * Never use resend() as an account-existence check.
         * Supabase can return HTTP 200 with an empty object for
         * an unknown email. Authenticate first, then create only
         * when the saved cloud credentials do not identify an
         * existing account.
         */
        let loginResult = null;

        try {
          loginResult = await signIn({ email, password });
        } catch (loginError) {
          if (isEmailNotConfirmedError(loginError)) {
            await resendVerification(email);

            showVerification(email);
            setMessage(
              '#verificationMsg',
              'Supabase accepted the verification request. Email delivery is not confirmed; check your inbox and spam folder. If no email arrives, contact support rather than creating another account.'
            );
            return;
          }

          if (!isInvalidCredentialsError(loginError)) {
            throw loginError;
          }
        }

        if (loginResult?.user) {
          if (!isEmailVerified(loginResult.user)) {
            throw new Error(
              'The cloud account signed in but its email is not verified. Request a verification email and try again.'
            );
          }

          await completePendingSetup(loginResult.user);
          showLock();
          return;
        }

        const signupResult = await signUp({ email, password });
        const signupUser = signupResult?.user;

        if (!signupUser || !Array.isArray(signupUser.identities)) {
          throw new Error(
            'Supabase returned an incomplete registration response. Your local setup and encryption key are preserved. Retry when the connection is stable.'
          );
        }

        if (signupUser.identities.length === 0) {
          throw new Error(
            'A cloud account already exists for this email, but the password entered did not sign in to it. Use the correct cloud password or reset that account’s password. Your local setup and encryption key have been preserved.'
          );
        }

        if (signupResult.session && isEmailVerified(signupUser)) {
          await completePendingSetup(signupUser);
          showLock();
          return;
        }

        showVerification(email);
        setMessage(
          '#verificationMsg',
          'Supabase created the cloud account. Verify the email before continuing.'
        );
        return;
      }

      /*
       * First attempt: refuse to adopt an existing key.
       * Save the pending credentials before key creation so
       * an interrupted setup can be resumed with the same PIN.
       */
      if (await hasExistingLocalData()) {
        throw new Error(
          'This device already contains a local account or financial history. New registration cannot replace it. Your existing data has been preserved.'
        );
      }

      if (await hasLocalDataKey()) {
        throw new Error(
          'An existing encryption key was detected on this device. Registration cannot overwrite it.'
        );
      }

      const localCredentials = await prepareLocalCredentials({
        accountName,
        displayName,
        email,
        pin: pin1,
        pinLength
      });

      localCredentials.localUserId = localUserId;

      if (!savePendingSetup(localCredentials)) {
        throw new Error(
          'Could not save registration progress on this device.'
        );
      }

      await initializeDataKey(pin1);

      localCredentials.recoveryEnvelope = await createRecoveryEnvelope(
        pin1,
        RECOVERY_PUBLIC_KEY,
        RECOVERY_KEY_ID
      );

      if (!savePendingSetup(localCredentials)) {
        throw new Error(
          'Could not save the recovery envelope on this device. Cloud registration has not continued.'
        );
      }

      clearActiveDataKey();

      const signupResult = await signUp({ email, password });
      const signupUser = signupResult?.user;

      if (!signupUser || !Array.isArray(signupUser.identities)) {
        throw new Error(
          'Supabase returned an incomplete registration response. Your local setup and encryption key are preserved. Please retry when the connection is stable.'
        );
      }

      if (signupUser.identities.length === 0) {
        throw new Error(
          'A cloud account already exists for this email. Sign in with that account or use a different email address. Your local setup and encryption key have been preserved.'
        );
      }

      if (signupResult.session && isEmailVerified(signupUser)) {
        await completePendingSetup(signupUser);
        showLock();
        return;
      }

      showVerification(email);

      setMessage(
        '#verificationMsg',
        'Supabase created the cloud account. Verify the email before continuing.'
      );

    } catch (error) {
      clearActiveDataKey();
      state.encryptionKey = null;

      // Keep the original failure visible during registration diagnosis.
      console.error('ExpenseTracker registration failed:', error);

      const diagnosticMessage =
        typeof error?.message === 'string' && error.message.trim()
          ? error.message.trim()
          : `Registration failed (${error?.name || 'unknown error'}). Open DevTools Console and share the "ExpenseTracker registration failed" entry.`;

      message.textContent = diagnosticMessage;

    } finally {
      state.busy = false;
      submitButton.disabled = false;
    }
  });

  /* ---------- registration / sign-in navigation ---------- */

  $('#showSignIn').addEventListener('click', () => {
    show('signIn');
    setMessage('#siMsg', '');
  });

  $('#showSignUp').addEventListener('click', () => {
    show('setup');
    setMessage('#suMsg', '');
  });

  /* ---------- sign-in ---------- */

  $('#signInForm').addEventListener('submit', async event => {
    event.preventDefault();

    if (state.busy) return;

    const email = $('#siEmail').value.trim().toLowerCase();
    const password = $('#siPassword').value;

    setMessage('#siMsg', '');

    if (!validEmail(email) || !password) {
      setMessage('#siMsg', 'Enter your email and password.');
      return;
    }

    state.busy = true;

    const button =
      $('#signInForm').querySelector('[type="submit"]');

    button.disabled = true;

    try {
      const result = await signIn({ email, password });
      const user = result.user;

      if (!user || !isEmailVerified(user)) {
        if (
          state.auth?.cloudUserId
          && String(state.auth.email || '').toLowerCase() === email
        ) {
          await cloudSignOut();
          await discardLegacyAccount('Cloud account is not email-verified.');
          return;
        }

        await cloudSignOut();

        show('setup');

        setMessage(
          '#suMsg',
          'This account has not completed mandatory email verification. It cannot access ExpenseTracker. Start a new registration.'
        );

        return;
      }

      /*
       * A verified registration may still be pending its
       * first local-to-cloud recovery-envelope upload.
       * Complete that flow before checking the cloud row.
       */
      if (readPendingSetup()) {
        try {
          await completePendingSetup(user);
        } catch (error) {
          try {
            await cloudSignOut();
          } catch {}

          throw error;
        }

        showLock();
        return;
      }

      const recoveryReady = await hasRecoveryEnvelope(user.id);

      if (!recoveryReady) {
        await cloudSignOut();

        if (state.auth?.cloudUserId === user.id) {
          await discardLegacyAccount('Matching cloud account has no required recovery envelope.');
          return;
        }

        if (state.auth || await hasExistingLocalData()) {
          show('signIn');
          setMessage(
            '#siMsg',
            'This cloud account was not created through the required verified registration. Your other local account and its data were preserved.'
          );
          return;
        }

        show('setup');
        setMessage(
          '#suMsg',
          'This cloud account was created without the required recovery setup and cannot be used. Create a new account to continue.'
        );
        return;
      }

      /*
       * Backfill the cloud account profile from the original device's
       * saved account name. A new device never supplies this value.
       */
      if (
        state.auth?.cloudUserId === user.id
        && (state.auth.accountName || state.auth.name)
      ) {
        await ensureAccountProfile(
          user.id,
          state.auth.accountName || state.auth.name
        );
      }

      if (!state.auth?.hash) {
        /*
         * A fresh browser has no local PIN envelope. Require a
         * fresh email magic-link confirmation before restoring
         * the original account DEK on this device.
         */
        const challenge = await requestRecoveryChallenge();

        if (!challenge?.challenge) {
          throw new Error('Could not create a recovery authorization. Your cloud records remain unchanged.');
        }

        try {
          // Keep the authenticated session until the email request succeeds.
          // If Supabase rejects the request, use that session to cancel the
          // unused challenge so it cannot be redeemed later.
          await sendRecoveryEmailLink(email, challenge.challenge);
        } catch (emailError) {
          try {
            await cancelRecoveryChallenge(challenge.challenge);
          } catch (cancelError) {
            console.warn('Could not cancel unused recovery challenge:', cancelError);
          }

          throw emailError;
        }

        /*
         * Keep the current Supabase session and the PKCE verifier
         * created by signInWithOtp. Signing out here clears the
         * verifier from Supabase's local auth storage, so the
         * magic link cannot exchange its authorization code for
         * a verified session when it returns to this device.
         */
        setMessage(
          '#siMsg',
          'A recovery link has been sent to your verified email. Keep this browser open and open the link here to continue. Your existing devices and cloud records are unchanged.'
        );

        return;
      }

      if (
        state.auth.cloudUserId
        && state.auth.cloudUserId !== user.id
      ) {
        await cloudSignOut();

        showLock();

        setMessage(
          '#lkMsg',
          'Cloud account mismatch. Your local account remains unchanged.'
        );

        return;
      }

      if (!state.auth.cloudUserId) {
        await cloudSignOut();

        showLock();

        setMessage(
          '#lkMsg',
          'Local account preserved. Cloud migration is not yet available, so no account association was made.'
        );

        return;
      }

      showLock();

    } catch (error) {
      const message = String(error?.message || '');

      /*
       * Supabase rejects unverified users before returning
       * a user object. If this is the same legacy cloud identity
       * already linked to this device, retire its local test data.
       * Other sign-in failures (wrong password, network, etc.)
       * must never trigger local deletion.
       */
      if (
        /email not confirmed|email_not_confirmed|email is not confirmed/i.test(message)
        && state.auth?.cloudUserId
        && String(state.auth.email || '').toLowerCase() === email
      ) {
        try {
          await cloudSignOut();
        } catch {}

        await discardLegacyAccount('Supabase rejected the linked legacy account because its email is not verified.');
        return;
      }

      setMessage(
        '#siMsg',
        message || 'Sign-in failed.'
      );

    } finally {
      state.busy = false;
      button.disabled = false;
    }
  });


  /* ---------- new-device encryption recovery ---------- */

  for (const selector of ['#recoveryPin', '#recoveryPinConfirm']) {
    $(selector).addEventListener('input', event => {
      event.target.value = event.target.value.replace(/\\D/g, '').slice(0, 6);
    });
  }

  $('#recoveryPinLength').addEventListener('change', () => {
    const length = Number($('#recoveryPinLength').value) === 6 ? 6 : 4;
    for (const selector of ['#recoveryPin', '#recoveryPinConfirm']) {
      const input = $(selector);
      input.maxLength = length;
      input.value = input.value.slice(0, length);
      input.placeholder = `Enter ${length}-digit PIN`;
    }
  });

  $('#recoveryForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;

    const displayName = $('#recoveryDisplayName').value.trim();
    const pinLength = Number($('#recoveryPinLength').value) === 6 ? 6 : 4;
    const pin = $('#recoveryPin').value;
    const confirmPin = $('#recoveryPinConfirm').value;

    if (!pendingRecoveryChallenge || !/^[a-f0-9]{64}$/.test(pendingRecoveryChallenge)) {
      setMessage('#recoveryMsg', 'The recovery authorization is missing or invalid. Sign in again and request a new recovery link.');
      return;
    }
    if (!validName(displayName)) {
      setMessage('#recoveryMsg', 'Enter a valid display name.');
      return;
    }
    if (!validPin(pin, pinLength) || pin !== confirmPin) {
      setMessage('#recoveryMsg', 'Enter matching PINs with the selected number of digits.');
      return;
    }

    const submit = $('#recoveryForm').querySelector('[type="submit"]');
    state.busy = true;
    submit.disabled = true;

    try {
      const user = await getCurrentUser();
      if (!user || !isEmailVerified(user)) {
        throw new Error('A freshly verified email session is required. Sign in again and request a new recovery link.');
      }

      if (state.auth || await hasLocalDataKey() || await hasExistingLocalData()) {
        throw new Error('This browser already contains local account data or an encryption key. Recovery will not overwrite it. Use a clean browser profile or another device.');
      }

      const cloudProfile = await getAccountProfile(user.id);
      if (!cloudProfile?.accountName) {
        throw new Error('This cloud account has no synchronized account name yet. Sign in on the device where it was originally registered, then open Settings to synchronize the account profile.');
      }

      const response = await redeemRecoveryChallenge(pendingRecoveryChallenge);
      if (!response?.dataKey || response.keyVersion !== 1) {
        throw new Error('The recovery service returned an unsupported key response.');
      }

      const salt = b64(rnd(16));
      const hash = await hashPin(pin, salt);

      await restoreDataKeyFromRecovery(response.dataKey, pin);

      const recoveredAuth = {
        name: cloudProfile.accountName,
        accountName: cloudProfile.accountName,
        displayName,
        email: user.email,
        salt,
        hash,
        pinLength,
        createdAt: new Date().toISOString(),
        cloudUserId: user.id
      };

      state.auth = recoveredAuth;
      if (!saveAuth()) {
        state.auth = null;
        clearActiveDataKey();
        throw new Error('Could not save this device’s account profile. The cloud account and records remain unchanged.');
      }

      pendingRecoveryChallenge = null;
      setMessage('#recoveryMsg', 'Encryption key restored. Loading your cloud financial history…');
      await unlock();

    } catch (error) {
      console.error('ExpenseTracker encryption recovery failed:', error);
      setMessage(
        '#recoveryMsg',
        error.message || 'Recovery failed. Your cloud records and other devices were not changed.'
      );
    } finally {
      state.busy = false;
      submit.disabled = false;
    }
  });

  /* ---------- verification actions ---------- */

  $('#checkVerification').addEventListener(
    'click',
    checkVerification
  );

  $('#resendVerification').addEventListener(
    'click',
    async () => {
      if (!pendingEmail) return;

      const button = $('#resendVerification');

      button.disabled = true;

      try {
        await resendVerification(pendingEmail);

        setMessage(
          '#verificationMsg',
          'Supabase accepted the verification request. Email delivery is not confirmed. Check your inbox and spam folder.'
        );

      } catch (error) {
        setMessage(
          '#verificationMsg',
          error.message || 'Could not resend verification email.'
        );

      } finally {
        button.disabled = false;
      }
    }
  );

  $('#changeVerificationEmail').addEventListener(
    'click',
    async () => {
      const pending = readPendingSetup();

      if (!pending) {
        setMessage(
          '#verificationMsg',
          'Email changes for existing accounts must be handled through cloud account settings.'
        );

        return;
      }

      const email = prompt('Enter your new email address:');

      if (!email) return;

      if (!validEmail(email)) {
        setMessage(
          '#verificationMsg',
          'Enter a valid email address.'
        );

        return;
      }

      try {
        await cloudSignOut();

        clearPendingSetup();

        $('#suEmail').value = email.trim().toLowerCase();

        show('setup');

        setMessage(
          '#suMsg',
          'Please create your account again using the new email address.'
        );

      } catch (error) {
        setMessage(
          '#verificationMsg',
          error.message || 'Could not change email address.'
        );
      }
    }
  );

  $('#verificationSignOut').addEventListener(
    'click',
    async () => {
      try {
        await cloudSignOut();
        show('signIn');

      } catch (error) {
        setMessage(
          '#verificationMsg',
          error.message || 'Could not sign out.'
        );
      }
    }
  );

  /* ---------- existing profile completion ---------- */

  $('#profileSetupForm').addEventListener('submit', event => {
    event.preventDefault();

    const displayName = $('#profileSetupName').value.trim();
    const message = $('#profileSetupMsg');

    message.textContent = '';

    if (!validName(displayName)) {
      message.textContent = 'Enter a valid display name.';
      $('#profileSetupName').focus();
      return;
    }

    if (!state.auth) {
      message.textContent = 'Local account information is unavailable.';
      return;
    }

    const previousAuth = { ...state.auth };

    state.auth = {
      ...state.auth,
      displayName,
      name: state.auth.accountName || state.auth.name
    };

    if (!saveAuth()) {
      state.auth = previousAuth;

      message.textContent =
        'Could not save your profile. Please try again.';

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
    } else if (state.pinBuf.length < getPinLength()) {
      state.pinBuf += key;
    }

    updateDots();

    if (state.pinBuf.length === getPinLength()) {
      tryPin();
    }
  });

  /* ---------- biometric unlock ---------- */

  $('#bioBtn').addEventListener('click', async () => {
    if (state.busy || !state.auth?.bio) return;

    state.busy = true;
    $('#bioBtn').disabled = true;
    setMessage('#lkMsg', 'Waiting for device authentication…');

    try {
      state.encryptionKey = await unlockDataKeyWithBiometric();
      void recordSecurityEvent('biometric_succeeded', 'biometric');
      await unlock();
    } catch (error) {
      state.encryptionKey = null;
      state.items = [];
      clearActiveDataKey();
      void recordSecurityEvent('biometric_failed', 'biometric');

      setMessage(
        '#lkMsg',
        error?.message || 'Biometric authentication failed. You can use your PIN.'
      );
    } finally {
      state.busy = false;
      $('#bioBtn').disabled = false;
    }
  });

  $('#modeBtn').addEventListener('click', () => {
    setPinMode($('#pinArea').hidden);

    setMessage('#lkMsg', '');

    checkLockout();
  });

  /* ---------- forgotten PIN ---------- */

  $('#forgot').addEventListener('click', async () => {
    await ask(
      'Forgot your device PIN?',
      'Your cloud password and device PIN are separate. If you remember your cloud password, sign out and sign back in to recover this account on a clean device. If you only forgot the PIN on this device, do not clear browser data or reset the app. Device PIN recovery is handled separately.',
      [CANCEL]
    );
  });

  /* ---------- forgotten cloud password ---------- */

  $('#forgotCloudPassword').addEventListener('click', async () => {
    const email = $('#siEmail').value.trim().toLowerCase();

    if (!validEmail(email)) {
      setMessage('#siMsg', 'Enter your registered email address first, then choose Forgot password.');
      $('#siEmail').focus();
      return;
    }

    const button = $('#forgotCloudPassword');
    button.disabled = true;
    setMessage('#siMsg', 'Requesting password-reset email…');

    try {
      await requestCloudPasswordReset(email);
      setMessage(
        '#siMsg',
        'If an account exists for that address, Supabase will send a password-reset link. Open it on this device and follow the instructions. Check your spam folder too.'
      );
    } catch (error) {
      setMessage('#siMsg', error.message || 'Could not request a password-reset email.');
    } finally {
      button.disabled = false;
    }
  });

  /* ---------- complete cloud password reset ---------- */

  $('#passwordResetForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;

    const password = $('#resetCloudPassword').value;
    const confirmation = $('#resetCloudPasswordConfirm').value;

    if (password.length < MIN_PASSWORD_LENGTH) {
      setMessage('#passwordResetMsg', 'Password must contain at least 8 characters.');
      $('#resetCloudPassword').focus();
      return;
    }

    if (password !== confirmation) {
      setMessage('#passwordResetMsg', 'Passwords do not match.');
      $('#resetCloudPasswordConfirm').focus();
      return;
    }

    const button = $('#passwordResetForm').querySelector('[type="submit"]');
    state.busy = true;
    button.disabled = true;

    try {
      await completeCloudPasswordReset(password);
      $('#resetCloudPassword').value = '';
      $('#resetCloudPasswordConfirm').value = '';
      await cloudSignOut();

      pendingPasswordRecovery = false;
      passwordRecoveryAuthorized = false;
      show('signIn');
      setMessage('#siMsg', 'Your cloud password was updated. Sign in with your new password. Your local encrypted financial data was not changed.');
    } catch (error) {
      setMessage('#passwordResetMsg', error.message || 'Could not update your cloud password. Request a new reset link if this one has expired.');
    } finally {
      state.busy = false;
      button.disabled = false;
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
      && Date.now() - state.hiddenAt
        >= state.prefs.autolock * 1000
    ) {
      lockApp();
    }

    state.hiddenAt = 0;
  });
}

/* ---------- account initialization ---------- */

export async function initializeAccount() {
  // A completed server tombstone lets a device that was offline during
  // account deletion erase its local encrypted copy when it reconnects.
  if (state.auth?.cloudUserId) {
    try {
      if (await wasCloudAccountDeleted(state.auth.cloudUserId)) {
        try { await cloudSignOut(); } catch {}
        clearActiveDataKey();
        state.encryptionKey = null;
        state.unlocked = false;
        state.items = [];
        state.auth = null;
        await resetApplicationData();
        return;
      }
    } catch (error) {
      console.warn('Could not check remote account deletion status:', error);
      // A network/status failure must never erase local data.
    }
  }

  // Never enter normal sign-in/device-recovery initialization during a
  // Supabase-issued password recovery session.
  if (pendingPasswordRecovery || passwordRecoveryAuthorized) {
    try {
      const session = await getSession();
      const user = session?.user ? await getCurrentUser() : null;
      if (!passwordRecoveryAuthorized && passwordRecoveryEventPromise) {
        // Give Supabase time to exchange the PKCE callback code and emit
        // PASSWORD_RECOVERY before deciding that the link is unauthorized.
        await Promise.race([
          passwordRecoveryEventPromise,
          new Promise(resolve => setTimeout(() => resolve(false), 15000))
        ]);
      }

      if (!passwordRecoveryAuthorized) {
        throw new Error('Supabase did not confirm this password-reset link. The link may be expired or its callback could not be verified. Request a new reset email.');
      }
      if (!user || !isEmailVerified(user)) {
        throw new Error('The password-reset link is invalid or expired. Request a new password-reset email.');
      }

      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('password_recovery');
      cleanUrl.searchParams.delete('code');
      window.history.replaceState({}, document.title, cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);

      $('#resetPasswordEmail').textContent = user.email || '';
      show('passwordReset');
      setMessage('#passwordResetMsg', 'Verified reset session. Choose a new cloud password.');
      return;
    } catch (error) {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('password_recovery');
      cleanUrl.searchParams.delete('code');
      window.history.replaceState({}, document.title, cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
      pendingPasswordRecovery = false;
      show('signIn');
      setMessage('#siMsg', error.message || 'Could not validate the password-reset link. Request a new one.');
      return;
    }
  }

  const recoveryChallenge = pendingRecoveryChallenge;

  if (recoveryChallenge) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('recovery_challenge');
    window.history.replaceState({}, document.title, cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    try {
      const session = await getSession();
      const user = session?.user ? await getCurrentUser() : null;

      if (!user || !isEmailVerified(user)) {
        show('signIn');
        setMessage('#siMsg', 'The recovery email link is not verified or has expired. Sign in again to request a fresh link.');
        return;
      }

      $('#recoveryEmail').textContent = user.email || '';
      show('recovery');
      setMessage('#recoveryMsg', 'Email ownership verified. Create this device’s local profile and PIN to restore your encrypted history.');
      return;
    } catch (error) {
      show('signIn');
      setMessage('#siMsg', error.message || 'Could not validate the recovery email link.');
      return;
    }
  }

  if (localStorage.getItem('xt_force_registration') === '1') {
    localStorage.removeItem('xt_force_registration');
    show('setup');
    setMessage(
      '#suMsg',
      'Legacy test account data has been cleared. Create a new account or sign in with an account that completed verified registration.'
    );
    return;
  }

  const pending = readPendingSetup();

  if (pending) {
    try {
      const session = await getSession();

      if (session?.user) {
        const user = await getCurrentUser();

        if (user && isEmailVerified(user)) {
          await completePendingSetup(user);
          showLock();
          return;
        }

        if (user && !isEmailVerified(user)) {
          showVerification(pending.email);
          setMessage(
            '#verificationMsg',
            'A cloud account is present but its email is not verified. Use the resend option, then follow the verification link.'
          );
          return;
        }
      }

      /*
       * A local pending setup does not prove that Supabase
       * created an account. Return to the registration form so
       * the user can re-enter the cloud password and safely
       * resume using the same local encryption key.
       */
      showPendingRegistrationForm(
        pending,
        'Your local registration setup is saved on this device, but the cloud account has not been confirmed. Re-enter the same password and PIN to safely resume.'
      );

    } catch (error) {
      showPendingRegistrationForm(
        pending,
        'Could not verify the cloud registration status: '
          + (error.message || 'connection error')
          + ' Your local setup and encryption key are preserved. Reconnect and retry.'
      );
    }

    return;
  }

  if (state.auth?.cloudUserId) {
    let cachedSessionUserId = null;
    try {
      /*
       * A missing session is the normal signed-out state.
       * Do not call getUser() without a session: Supabase
       * correctly returns "Auth session missing" in that case.
       * Keep local data intact and show the sign-in screen.
       */
      const session = await getSession();
      cachedSessionUserId = session?.user?.id || null;

      if (!session?.user) {
        show('signIn');
        setMessage(
          '#siMsg',
          'You are logged out. Sign in with the cloud account linked to this device. Your local encrypted data is preserved.'
        );
        return;
      }

      const user = await getCurrentUser();

      if (!user) {
        show('signIn');
        setMessage(
          '#siMsg',
          'Sign in to verify this cloud account before opening ExpenseTracker.'
        );
        return;
      }

      /*
       * A different signed-in cloud identity must never
       * cause this device's existing local account to be erased.
       */
      if (user.id !== state.auth.cloudUserId) {
        await cloudSignOut();
        show('signIn');
        setMessage(
          '#siMsg',
          'A different cloud account is signed in. Your existing local account and financial data were preserved. Sign in with the account linked to this device.'
        );
        return;
      }

      if (!isEmailVerified(user)) {
        await cloudSignOut();
        await discardLegacyAccount('Existing local cloud account is not email-verified.');
        return;
      }

      if (!(await hasRecoveryEnvelope(user.id))) {
        await cloudSignOut();
        await discardLegacyAccount('Existing cloud account has no required recovery envelope.');
        return;
      }

      showLock();
      return;

    } catch (error) {
      /*
       * Permit local PIN unlock only for a device that already
       * completed verified cloud registration and recovery setup.
       * The cached session must match the locally linked cloud user,
       * and the local PIN verifier plus wrapped DEK must exist.
       */
      let localUnlockAvailable = false;
      if (
        isNetworkUnavailableError(error)
        && cachedSessionUserId === state.auth.cloudUserId
        && state.auth.salt
        && state.auth.hash
      ) {
        try {
          localUnlockAvailable = await hasLocalDataKey();
        } catch {
          localUnlockAvailable = false;
        }
      }

      if (localUnlockAvailable) {
        console.info('Cloud verification unavailable; allowing verified local PIN unlock.');
        showLock();
        setMessage(
          '#lkMsg',
          'Offline mode: unlock with your PIN. Cloud synchronization will resume when you reconnect.'
        );
        return;
      }

      console.error('Could not validate existing cloud account:', error);
      show('signIn');
      setMessage(
        '#siMsg',
        'Could not verify your cloud account right now. Connect to the internet and sign in again. No local data was deleted.'
      );
      return;
    }
  }

  if (state.auth?.hash || await hasExistingLocalData()) {
    await discardLegacyAccount('Local account predates mandatory cloud verification.');
    return;
  }

  show('signIn');
}

/* ---------- change PIN dialog ---------- */

export async function changePin() {
  if (!state.auth?.salt || !state.auth?.hash) {
    toast('Account security information is unavailable.');
    return;
  }

  const currentLength = getPinLength();

  const dialog = document.createElement('dialog');

  dialog.style.cssText = `
    width:min(90%,360px);
    max-width:360px;
    padding:24px;
    border:1px solid #333;
    border-radius:16px;
    background:#111;
    color:#fff;
  `;

  dialog.innerHTML = `
    <form id="pinChangeForm">
      <h3 style="margin:0 0 18px">Change PIN</h3>

      <label for="oldPin">Current ${currentLength}-digit PIN</label>
      <input
        id="oldPin"
        type="password"
        inputmode="numeric"
        maxlength="${currentLength}"
        pattern="[0-9]{${currentLength}}"
        autocomplete="current-password"
        required
        style="display:block;width:100%;box-sizing:border-box;margin:8px 0 16px;padding:12px;border-radius:8px"
      >

      <label for="newPinLength">New PIN length</label>
      <select id="newPinLength" required
        style="display:block;width:100%;margin:8px 0 16px;padding:12px">
        <option value="4">4 digits</option>
        <option value="6">6 digits</option>
      </select>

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
        style="display:block;width:100%;box-sizing:border-box;margin:8px 0 12px;padding:12px;border-radius:8px"
        required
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
  const lengthSelect = dialog.querySelector('#newPinLength');
  const errorMessage = dialog.querySelector('#pinChangeError');

  lengthSelect.value = String(currentLength);

  function updateNewPinLength() {
    const length = Number(lengthSelect.value);

    for (const input of [newInput, confirmInput]) {
      input.maxLength = length;
      input.pattern = `[0-9]{${length}}`;
      input.placeholder = `Enter ${length}-digit PIN`;
      input.value = input.value.slice(0, length);
    }

    errorMessage.textContent = '';
  }

  lengthSelect.addEventListener('change', updateNewPinLength);

  [oldInput, newInput, confirmInput].forEach(input => {
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '');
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
      const newLength = Number(lengthSelect.value);

      if (!validPin(oldPin, currentLength)) {
        errorMessage.textContent =
          `Enter your current ${currentLength}-digit PIN.`;
        return;
      }

      if (!validPin(newPin, newLength)) {
        errorMessage.textContent =
          `New PIN must contain exactly ${newLength} digits.`;
        return;
      }

      if (!validPin(confirmPin, newLength)) {
        errorMessage.textContent =
          `Confirmation PIN must contain exactly ${newLength} digits.`;
        return;
      }

      if (newPin !== confirmPin) {
        errorMessage.textContent = 'New PINs do not match.';
        return;
      }

      if (oldPin === newPin) {
        errorMessage.textContent =
          'New PIN must differ from your current PIN.';
        return;
      }

      result = { oldPin, newPin, newLength };

      dialog.close();
    });
  });

  updateNewPinLength();
  dialog.showModal();

  const pinValues = await pinValuesPromise;

  if (!pinValues) return;

  try {
    const currentHash = await hashPin(
      pinValues.oldPin,
      state.auth.salt
    );

    if (currentHash !== state.auth.hash) {
      toast('Current PIN is incorrect.');
      return;
    }

    /*
     * Rewrap the same DEK before changing the local
     * PIN verifier. Existing encrypted data is unaffected.
     */
    const keyExists = await hasLocalDataKey();

    if (keyExists) {
      await changeDataKeyPin(
        pinValues.oldPin,
        pinValues.newPin
      );
    }

    const previousAuth = { ...state.auth };
    const salt = b64(rnd(16));

    const hash = await hashPin(
      pinValues.newPin,
      salt
    );

    state.auth = {
      ...state.auth,
      salt,
      hash,
      pinLength: pinValues.newLength
    };

    if (!saveAuth()) {
      state.auth = previousAuth;

      if (keyExists) {
        try {
          await changeDataKeyPin(
            pinValues.newPin,
            pinValues.oldPin
          );
        } catch {
          toast(
            'PIN metadata could not be saved and key rollback failed. Keep this device open and contact support.'
          );
          return;
        }
      }

      toast('Could not save the new PIN.');
      return;
    }

    state.pinBuf = '';
    updateDots();

    toast('PIN changed successfully.');

    return true;

  } catch (error) {
    toast(error.message || 'Could not update PIN.');
  }
}
