'use strict';

import { state } from './core.js';
import { hashPin } from './crypto.js';
import { requestPinWithKeypad } from './auth.js';
import { deleteCloudAccount } from './cloud-auth.js';
import { resetApplicationData } from './storage/reset.js';
import { clearActiveDataKey } from './key-manager.js';
import { toast } from './ui.js';

function passwordDialog() {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.style.cssText = 'width:min(calc(100% - 40px),380px);max-width:380px;padding:24px;border:1px solid var(--sep);border-radius:18px;background:var(--card);color:var(--text);box-shadow:0 20px 60px rgba(0,0,0,.28)';
    dialog.innerHTML = `
      <form id="accountDeleteForm">
        <h3 style="margin:0 0 8px">Delete cloud account</h3>
        <p style="color:var(--muted);font-size:13px;line-height:1.5">Enter your current cloud password. This verifies ownership before the permanent deletion request.</p>
        <label for="accountDeletePassword">Cloud password</label>
        <input id="accountDeletePassword" type="password" autocomplete="current-password" required style="display:block;width:100%;box-sizing:border-box;margin:8px 0 14px;padding:12px;border-radius:9px">
        <label for="accountDeleteConfirm">Type DELETE to confirm</label>
        <input id="accountDeleteConfirm" type="text" autocomplete="off" autocapitalize="characters" required style="display:block;width:100%;box-sizing:border-box;margin:8px 0 12px;padding:12px;border-radius:9px">
        <p id="accountDeleteError" role="alert" style="min-height:18px;color:#dc5555;font-size:13px"></p>
        <div style="display:flex;justify-content:flex-end;gap:10px">
          <button type="button" id="cancelAccountDelete">Cancel</button>
          <button type="submit" class="danger">Delete account permanently</button>
        </div>
      </form>
    `;
    const form = dialog.querySelector('#accountDeleteForm');
    const password = dialog.querySelector('#accountDeletePassword');
    const confirm = dialog.querySelector('#accountDeleteConfirm');
    const error = dialog.querySelector('#accountDeleteError');
    let result = null;
    const finish = value => {
      result = value;
      dialog.close();
    };
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!password.value) {
        error.textContent = 'Enter your cloud password.';
        password.focus();
        return;
      }
      if (confirm.value.trim() !== 'DELETE') {
        error.textContent = 'Type DELETE exactly to confirm.';
        confirm.focus();
        return;
      }
      finish(password.value);
    });
    dialog.querySelector('#cancelAccountDelete').addEventListener('click', () => finish(null));
    dialog.addEventListener('close', () => {
      const value = result;
      password.value = '';
      dialog.remove();
      resolve(value);
    }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
    password.focus();
  });
}

export async function deleteAccountFlow() {
  const auth = state.auth;
  if (!auth?.cloudUserId || !auth?.email || !auth?.salt || !auth?.hash) {
    toast('Account security information is unavailable.');
    return;
  }

  const pin = await requestPinWithKeypad({
    pinLength: auth.pinLength || 4,
    verify: async submittedPin => {
      const submittedHash = await hashPin(submittedPin, auth.salt);
      return submittedHash === auth.hash;
    }
  });
  if (pin === null) return;

  const password = await passwordDialog();
  if (password === null) return;

  const proceed = window.confirm(
    'PERMANENT ACCOUNT DELETION\n\nThis permanently deletes your cloud account, cloud financial records, account profile, recovery information and this device’s local encrypted data. Other devices will erase their local copies when they next open ExpenseTracker while online. Devices that remain offline may retain encrypted local data until they reconnect and reopen the app.\n\nThis cannot be undone. Continue?'
  );
  if (!proceed) return;

  try {
    await deleteCloudAccount(password, auth.cloudUserId, auth.email);
    clearActiveDataKey();
    state.encryptionKey = null;
    state.unlocked = false;
    state.items = [];
    state.auth = null;

    // The server has confirmed permanent deletion. Local cleanup is now safe.
    await resetApplicationData();
  } catch (error) {
    toast(error?.message || 'Account deletion failed. Local data has been preserved.');
  } finally {
    // Do not retain the password in the dialog's DOM or local state.
  }
}
