'use strict';

import { $, state, saveAuth, savePrefs } from './core.js';
import { b64, rnd, hashPin } from './crypto.js';
import { show } from './ui.js';
import { unlock } from './auth.js';
import { redeemExistingDeviceKeyWithPassword } from './cloud-auth.js';
import { hasLocalDataKey, replaceDataKeyPinFromRecovery, clearActiveDataKey } from './key-manager.js';
import { replaceLocalKeyEnvelope } from './storage/key-store.js';
import { recordSecurityEvent } from './monitoring.js';

let initialized = false;

function validPin(pin, length) {
  return new RegExp(`^\\d{${length}}$`).test(String(pin || ''));
}

function message(element, value) {
  if (element) element.textContent = value || '';
}

export function setupPinRecovery() {
  if (initialized) return;
  initialized = true;

  const overlay = document.createElement('section');
  overlay.id = 'pinRecoveryOverlay';
  overlay.hidden = true;
  overlay.style.cssText = 'position:fixed;inset:0;z-index:10000;overflow:auto;background:var(--bg,#fff);color:var(--text,#17191d);padding:24px 18px;display:none;align-items:center;justify-content:center;';
  overlay.innerHTML = `
    <div class="fcard" style="width:min(100%,420px);margin:auto">
      <h1 style="margin-top:0">Reset device PIN</h1>
      <p class="mut">Authenticate with your cloud password to recover this device’s existing encryption key. Your financial records will remain unchanged.</p>
      <form id="pinRecoveryPasswordForm" autocomplete="off">
        <div id="pinRecoveryPasswordStage">
          <input id="pinRecoveryCloudPassword" type="password" autocomplete="current-password" placeholder="Cloud account password" required>
          <div class="msg" id="pinRecoveryPasswordMsg"></div>
          <button class="primary" type="submit">Verify cloud password</button>
          <button class="link" type="button" id="pinRecoveryForgotPassword">Forgot cloud password?</button>
        </div>
        <div id="pinRecoveryNewPinStage" hidden>
          <p class="mut">Cloud password verified. Create a new device PIN.</p>
          <label for="pinRecoveryLength">PIN length</label>
          <select id="pinRecoveryLength">
            <option value="4">4-digit PIN</option>
            <option value="6">6-digit PIN</option>
          </select>
          <input id="pinRecoveryNewPin" type="password" inputmode="numeric" maxlength="4" autocomplete="new-password" placeholder="New PIN" required>
          <input id="pinRecoveryConfirmPin" type="password" inputmode="numeric" maxlength="4" autocomplete="new-password" placeholder="Confirm new PIN" required>
          <div class="msg" id="pinRecoveryNewPinMsg"></div>
          <button class="primary" id="pinRecoverySave" type="button">Save new PIN and unlock</button>
        </div>
        <button class="secondary" id="pinRecoveryCancel" type="button">Cancel</button>
      </form>
    </div>`;

  document.body.appendChild(overlay);
  const passwordStage = overlay.querySelector('#pinRecoveryPasswordStage');
  const pinStage = overlay.querySelector('#pinRecoveryNewPinStage');
  const passwordForm = overlay.querySelector('#pinRecoveryPasswordForm');
  const passwordInput = overlay.querySelector('#pinRecoveryCloudPassword');
  const passwordMsg = overlay.querySelector('#pinRecoveryPasswordMsg');
  const pinMsg = overlay.querySelector('#pinRecoveryNewPinMsg');
  let recoveredDataKey = null;

  function close() {
    recoveredDataKey = null;
    passwordInput.value = '';
    overlay.hidden = true;
    overlay.style.display = 'none';
    passwordStage.hidden = false;
    pinStage.hidden = true;
    message(passwordMsg, '');
    message(pinMsg, '');
  }

  function open() {
    if (!state.auth?.cloudUserId || !state.auth?.email) {
      message($('#lkMsg'), 'This device is missing its cloud account identity. Your local data has not been changed.');
      return;
    }
    recoveredDataKey = null;
    passwordInput.value = '';
    passwordStage.hidden = false;
    pinStage.hidden = true;
    passwordInput.required = true;
    overlay.querySelector('#pinRecoveryNewPin').required = false;
    overlay.querySelector('#pinRecoveryConfirmPin').required = false;
    message(passwordMsg, '');
    message(pinMsg, '');
    overlay.hidden = false;
    overlay.style.display = 'flex';
    passwordInput.focus();
  }

  // Capture the click before the legacy informational handler in auth.js.
  document.addEventListener('click', event => {
    if (event.target.closest('#forgot')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      open();
    }
  }, true);

  overlay.querySelector('#pinRecoveryCancel').addEventListener('click', close);

  overlay.querySelector('#pinRecoveryForgotPassword').addEventListener('click', () => {
    const email = state.auth?.email || '';
    close();
    $('#siEmail').value = email;
    show('signIn');
    message($('#siMsg'), 'Use “Forgot password?” to reset your cloud password. After signing in with the new password, return to Forgot PIN.');
    $('#siEmail').focus();
  });

  passwordForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;
    if (!state.auth?.cloudUserId || !(await hasLocalDataKey())) {
      message(passwordMsg, 'This device’s existing encryption key is unavailable. Nothing was changed. Do not clear browser data or reset the app.');
      return;
    }

    state.busy = true;
    const submit = passwordStage.querySelector('[type="submit"]');
    submit.disabled = true;
    message(passwordMsg, 'Verifying cloud password and retrieving the existing account key…');

    try {
      const response = await redeemExistingDeviceKeyWithPassword(
        passwordInput.value,
        state.auth.cloudUserId,
        state.auth.email
      );
      recoveredDataKey = response.dataKey;
      passwordInput.value = '';
      passwordInput.required = false;
      passwordStage.hidden = true;
      pinStage.hidden = false;
      overlay.querySelector('#pinRecoveryNewPin').required = true;
      overlay.querySelector('#pinRecoveryConfirmPin').required = true;
      message(pinMsg, 'Password verified. Choose a new PIN.');
      overlay.querySelector('#pinRecoveryNewPin').focus();
    } catch (error) {
      message(passwordMsg, error.message || 'Cloud password verification failed.');
    } finally {
      state.busy = false;
      submit.disabled = false;
    }
  });

  const lengthSelect = overlay.querySelector('#pinRecoveryLength');
  for (const selector of ['#pinRecoveryNewPin', '#pinRecoveryConfirmPin']) {
    overlay.querySelector(selector).addEventListener('input', event => {
      const length = Number(lengthSelect.value);
      event.target.value = event.target.value.replace(/\D/g, '').slice(0, length);
    });
  }
  lengthSelect.addEventListener('change', () => {
    const length = Number(lengthSelect.value);
    for (const selector of ['#pinRecoveryNewPin', '#pinRecoveryConfirmPin']) {
      const input = overlay.querySelector(selector);
      input.maxLength = length;
      input.value = input.value.slice(0, length);
    }
  });

  overlay.querySelector('#pinRecoverySave').addEventListener('click', async () => {
    if (state.busy) return;
    const length = Number(lengthSelect.value) === 6 ? 6 : 4;
    const newPin = overlay.querySelector('#pinRecoveryNewPin').value;
    const confirmPin = overlay.querySelector('#pinRecoveryConfirmPin').value;

    if (!recoveredDataKey) {
      message(pinMsg, 'Cloud password verification has expired. Start again.');
      return;
    }
    if (!validPin(newPin, length) || newPin !== confirmPin) {
      message(pinMsg, 'Enter matching PINs with the selected number of digits.');
      return;
    }

    state.busy = true;
    const saveButton = overlay.querySelector('#pinRecoverySave');
    saveButton.disabled = true;
    const previousAuth = state.auth;
    let previousEnvelope = null;
    let recoveryCommitted = false;

    try {
      const salt = b64(rnd(16));
      const hash = await hashPin(newPin, salt);
      const result = await replaceDataKeyPinFromRecovery(recoveredDataKey, newPin);
      previousEnvelope = result.previousEnvelope;

      state.auth = { ...previousAuth, salt, hash, pinLength: length };
      if (!saveAuth()) {
        state.auth = previousAuth;
        await replaceLocalKeyEnvelope(previousEnvelope);
        clearActiveDataKey();
        throw new Error('Could not save the new device PIN. The previous key protection has been restored.');
      }

      state.prefs.fails = 0;
      state.prefs.lockUntil = 0;
      savePrefs();
      void recordSecurityEvent('pin_reset_completed', 'device_pin');

      await unlock();
      recoveryCommitted = true;
      close();
      message($('#lkMsg'), '');
    } catch (error) {
      if (previousEnvelope && !recoveryCommitted) {
        try {
          await replaceLocalKeyEnvelope(previousEnvelope);
          state.auth = previousAuth;
          saveAuth();
          clearActiveDataKey();
          state.encryptionKey = null;
          state.unlocked = false;
          state.items = [];
          show('lock');
          recoveredDataKey = null;
          passwordStage.hidden = false;
          pinStage.hidden = true;
          passwordInput.required = true;
          overlay.querySelector('#pinRecoveryNewPin').required = false;
          overlay.querySelector('#pinRecoveryConfirmPin').required = false;
        } catch (rollbackError) {
          console.error('PIN recovery rollback failed:', rollbackError);
          message(pinMsg, 'PIN recovery failed and automatic rollback needs attention. Do not close this browser or clear its data. ' + (rollbackError.message || ''));
          return;
        }
      }
      const errorText = error.message || 'Could not reset the device PIN. Existing financial records were not changed.';
      if (passwordStage.hidden) {
        message(pinMsg, errorText);
      } else {
        message(passwordMsg, errorText);
      }
    } finally {
      state.busy = false;
      saveButton.disabled = false;
    }
  });
}
