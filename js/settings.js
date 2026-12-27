'use strict';

import {
  $,
  K,
  state,
  esc,
  savePrefs,
  saveAuth
} from './core.js';

import {
  toast,
  ask,
  CANCEL
} from './ui.js';

import {
  changePin,
  lockApp
} from './auth.js';

import {
  bioRegister
} from './crypto.js';

/* ---------- connected backup functions ---------- */

let exportJSON = () => {};
let exportCSV = () => {};
let openImport = () => {};
let wipeData = () => {};

export function configureSettings({
  onExportJSON,
  onExportCSV,
  onImport,
  onWipe
}) {
  exportJSON = onExportJSON;
  exportCSV = onExportCSV;
  openImport = onImport;
  wipeData = onWipe;
}

/* ---------- settings rendering ---------- */

export function renderSet() {
  const auth = state.auth || {};
  const prefs = state.prefs;

  $('#v-set').innerHTML = `
    <!-- Preferences -->
    <div class="gt">Preferences</div>

    <div class="group">
      <div class="row">
        <span>Automatic lock</span>

        <select id="autolock">
          <option value="0" ${prefs.autolock === 0 ? 'selected' : ''}>
            Immediately
          </option>

          <option value="30" ${prefs.autolock === 30 ? 'selected' : ''}>
            After 30 sec
          </option>

          <option value="300" ${prefs.autolock === 300 ? 'selected' : ''}>
            After 5 min
          </option>

          <option value="-1" ${prefs.autolock === -1 ? 'selected' : ''}>
            Never
          </option>
        </select>
      </div>

      <div class="row">
        <label for="setEmail">Account email</label>
      </div>

      <div class="row">
        <input
          id="setEmail"
          type="email"
          value="${esc(auth.email || '')}"
          autocomplete="email"
        >

        <button class="lnk" id="saveEmail">
          Update
        </button>
      </div>
    </div>

    <!-- Security -->
    <div class="gt">Security</div>

    <div class="group">
      <div class="row">
        <span>Biometric unlock</span>

        <input
          type="checkbox"
          id="bioToggle"
          ${auth.bio ? 'checked' : ''}
          ${!state.bioAvail ? 'disabled' : ''}
        >
      </div>

      <div class="row">
        <button class="lnk" id="changePin">
          Change PIN
        </button>
      </div>

      <div class="row">
        <button class="lnk" id="lockNow">
          Lock app now
        </button>
      </div>
    </div>

    <div class="foot">
      ${
        state.bioAvail
          ? 'Use your device biometric authenticator to unlock Expense Tracker.'
          : 'Biometric authentication is not available on this device.'
      }
    </div>

    <!-- Backup and data -->
    <div class="gt">Backup & Data</div>

    <div class="group">
      <div class="row">
        <button class="lnk" id="exportJSON">
          Export JSON backup
        </button>
      </div>

      <div class="row">
        <button class="lnk" id="exportCSV">
          Export CSV
        </button>
      </div>

      <div class="row">
        <button class="lnk" id="importBackup">
          Import JSON backup
        </button>
      </div>
    </div>

    <div class="foot">
      Last backup:
      ${
        prefs.lastBackup
          ? esc(new Date(prefs.lastBackup).toLocaleString())
          : 'Never'
      }
    </div>

    <!-- Danger zone -->
    <div class="gt">Danger zone</div>

    <div class="group">
      <div class="row">
        <button class="lnk red" id="wipeData">
          Delete all app data
        </button>
      </div>
    </div>

    <div class="foot">
      This permanently removes your transactions, account, and preferences
      from this device. Export a backup first if you need one.
    </div>
  `;
}

/* ---------- settings actions ---------- */

let initialized = false;

export function setupSettings() {
  if (initialized) return;

  initialized = true;

  /* ---------- preference changes ---------- */

  $('#v-set').addEventListener('change', async event => {

    if (event.target.id === 'autolock') {
      const oldValue = state.prefs.autolock;
      const value = Number(event.target.value);

      state.prefs.autolock = value;

      if (!savePrefs()) {
        state.prefs.autolock = oldValue;
        renderSet();
        toast('Could not save preference');
        return;
      }

      toast('Auto-lock preference updated');
    }

    /* ---------- biometric toggle ---------- */

    if (event.target.id === 'bioToggle') {
      const enabled = event.target.checked;

      if (!enabled) {
        const oldAuth = { ...state.auth };

        state.auth.bio = null;

        if (!saveAuth()) {
          state.auth = oldAuth;
          renderSet();
          toast('Could not update biometric setting');
          return;
        }

        toast('Biometric unlock disabled');
        return;
      }

      if (!state.bioAvail) {
        event.target.checked = false;
        toast('Biometrics are unavailable');
        return;
      }

      try {
        const credential = await bioRegister(state.auth.email);

        const oldAuth = { ...state.auth };

        state.auth.bio = credential;

        if (!saveAuth()) {
          state.auth = oldAuth;
          renderSet();
          toast('Could not save biometric credential');
          return;
        }

        toast('Biometric unlock enabled');

      } catch (error) {
        event.target.checked = false;
        toast(error.message || 'Biometric registration failed');
      }
    }
  });

  /* ---------- button actions ---------- */

  $('#v-set').addEventListener('click', async event => {
    const target = event.target.closest('button');

    if (!target) return;

    switch (target.id) {

      case 'saveEmail': {
        const input = $('#setEmail');
        const email = input.value.trim();

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          toast('Enter a valid email address');
          return;
        }

        const oldAuth = { ...state.auth };

        state.auth.email = email;

        if (!saveAuth()) {
          state.auth = oldAuth;
          toast('Could not update email');
          return;
        }

        toast('Email updated');
        renderSet();
        break;
      }

      case 'changePin':
        await changePin();
        break;

      case 'lockNow':
        lockApp();
        break;

      case 'exportJSON':
        exportJSON();
        break;

      case 'exportCSV':
        exportCSV();
        break;

      case 'importBackup':
        openImport();
        break;

      case 'wipeData': {
        const result = await ask(
          'Delete all app data?',
          'This permanently removes your transactions, account, and preferences from this device. Export a backup first if you need one.',
          [
            CANCEL,
            {
              label: 'Delete everything',
              v: true,
              cls: 'danger'
            }
          ]
        );

        if (result === true) {
          await wipeData();
        }

        break;
      }
    }
  });
}
