
'use strict';

import {
  $,
  state,
  esc,
  savePrefs,
  saveAuth,
  applyTheme
} from './core.js';

import {
  toast,
  ask,
  show,
  CANCEL
} from './ui.js';

import {
  changePin,
  lockApp
} from './auth.js';

import {
  bioRegister
} from './crypto.js';

import { signOut as cloudSignOut } from './cloud-auth.js';
import { clearActiveDataKey } from './key-manager.js';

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

/* ---------- profile editing state ---------- */

let profileEditing = false;

/* ---------- settings rendering ---------- */

export function renderSet() {
  const auth = state.auth || {};
  const prefs = state.prefs;
  const isDark = prefs.theme === 'dark';

  $('#v-set').innerHTML = `
    <!-- Profile -->
    <div class="gt">Profile</div>

    <div class="profile-card">

      ${
        profileEditing
          ? `
            <div class="profile-edit-form">

              <label for="setName">Full name</label>
              <input
                id="setName"
                type="text"
                value="${esc(auth.name || '')}"
                maxlength="80"
                autocomplete="name"
                placeholder="Enter your full name"
                required
              >

              <label for="setEmail">Email address</label>
              <input
                id="setEmail"
                type="email"
                value="${esc(auth.email || '')}"
                autocomplete="email"
                placeholder="Enter email address"
                required
              >

              <div class="profile-edit-actions">
                <button type="button" class="lnk" id="cancelProfile">
                  Cancel
                </button>

                <button type="button" class="lnk" id="saveProfile">
                  Save changes
                </button>
              </div>

            </div>
          `
          : `
            <button
              type="button"
              class="profile-edit-btn"
              id="editProfile"
              aria-label="Edit profile"
              title="Edit profile"
            >
              <svg
                viewBox="0 0 24 24"
                width="19"
                height="19"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 20h9"/>
                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z"/>
              </svg>
            </button>

            <div class="profile-identity">
              <div class="profile-avatar">
                <svg
                  viewBox="0 0 24 24"
                  width="27"
                  height="27"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="8" r="4"/>
                  <path d="M5 21a7 7 0 0 1 14 0"/>
                </svg>
              </div>

              <div class="profile-name">
                ${esc(auth.name || 'Your name')}
              </div>

              <div class="profile-email">
                ${esc(auth.email || '')}
              </div>
            </div>
          `
      }

    </div>

    <!-- Account -->
    <div class="gt">Account</div>

    <div class="group">
      <div class="row">
        <button class="lnk" id="signOut">
          Log out
        </button>
      </div>
    </div>

    <div class="foot">
      Log out of your cloud account on this device. Your encrypted
      local transactions, account profile, and PIN remain saved.
    </div>

    <!-- Appearance -->
    <div class="gt">Appearance</div>

    <div class="group">
      <div class="row theme-row">
        <div class="theme-info">
          <span class="theme-label">Dark appearance</span>
          <span class="theme-description">
            ${isDark ? 'Dark mode is enabled' : 'Light mode is enabled'}
          </span>
        </div>

        <button
          type="button"
          class="theme-switch ${isDark ? 'active' : ''}"
          id="themeToggle"
          role="switch"
          aria-checked="${isDark}"
          aria-label="Toggle dark appearance"
        >
          <span class="theme-switch-track">
            <span class="theme-switch-thumb">
              ${isDark ? '☾' : '☀'}
            </span>
          </span>
        </button>
      </div>

      <div class="foot">
        Switch between light and dark appearance. Your preference
        stays saved until you change it.
      </div>
    </div>

    <!-- Preferences -->
    <div class="gt">Preferences</div>

    <div class="group">
      <div class="row">
        <span>Automatic lock</span>

        <select id="autolock">
          <option value="0" ${prefs.autolock === 0 ? 'selected' : ''}>
            Instantly
          </option>

          <option value="30" ${prefs.autolock === 30 ? 'selected' : ''}>
            After 30 seconds
          </option>

          <option value="120" ${prefs.autolock === 120 ? 'selected' : ''}>
            After 2 minutes
          </option>

          <option value="300" ${prefs.autolock === 300 ? 'selected' : ''}>
            After 5 minutes
          </option>

          <option value="-1" ${prefs.autolock === -1 ? 'selected' : ''}>
            Never
          </option>
        </select>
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
          ? 'Use your device biometric authenticator to unlock ExpenseTracker.'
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
      Permanently deletes all local transactions, including deleted records,
      account credentials, preferences, encryption keys, recovery material,
      and synchronization metadata. Your exported backup is the only way
      to restore your transaction history. This action cannot be undone.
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

      /* ---------- theme toggle ---------- */

      case 'themeToggle': {
        const oldTheme = state.prefs.theme;
        const newTheme = oldTheme === 'dark' ? 'light' : 'dark';

        state.prefs.theme = newTheme;
        applyTheme(newTheme);

        if (!savePrefs()) {
          state.prefs.theme = oldTheme;
          applyTheme(oldTheme);
          renderSet();

          toast('Could not save theme preference');
          return;
        }

        renderSet();

        toast(
          newTheme === 'dark'
            ? 'Dark mode enabled'
            : 'Light mode enabled'
        );

        break;
      }

      /* ---------- profile editing ---------- */

      case 'editProfile':
        profileEditing = true;
        renderSet();
        $('#setName')?.focus();
        break;

      case 'cancelProfile':
        profileEditing = false;
        renderSet();
        break;

      case 'saveProfile': {
        const nameInput = $('#setName');
        const emailInput = $('#setEmail');

        const name = nameInput.value.trim();
        const email = emailInput.value.trim();

        if (!name || name.length > 80) {
          toast('Enter a valid name');
          nameInput.focus();
          return;
        }

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          toast('Enter a valid email address');
          emailInput.focus();
          return;
        }

        const oldAuth = { ...state.auth };

        state.auth.name = name;
        state.auth.email = email;

        if (!saveAuth()) {
          state.auth = oldAuth;
          toast('Could not update profile');
          return;
        }

        profileEditing = false;
        renderSet();
        toast('Profile updated');

        break;
      }

      case 'signOut': {
        const result = await ask(
          'Log out of ExpenseTracker?',
          'You will return to the sign-in screen. Your encrypted local transactions, account profile, PIN, and recovery material will remain on this device. Logging out does not delete your data.',
          [
            CANCEL,
            {
              label: 'Log out',
              v: true
            }
          ]
        );

        if (result !== true) break;

        try {
          await cloudSignOut();

          state.unlocked = false;
          state.encryptionKey = null;
          state.items = [];
          clearActiveDataKey();

          show('signIn');
          toast('You have been logged out. Your local data is preserved.');
        } catch (error) {
          toast(error.message || 'Could not log out. Your account remains unchanged.');
        }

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

      /* ---------- delete all data ---------- */

      case 'wipeData': {
        const result = await ask(
          'Permanently delete all app data?',
          'This removes every local transaction, account credential, preference, encryption key, recovery item and synchronization record. Your exported backup is the only way to restore your transaction history. This cannot be undone.',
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
