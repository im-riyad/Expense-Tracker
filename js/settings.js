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
  lockApp,
  requestPinWithKeypad
} from './auth.js';

import { enableBiometricUnlock, disableBiometricUnlock } from './key-manager.js';
import { hashPin } from './crypto.js';

import {
  signOut as cloudSignOut,
  getAccountProfile,
  ensureAccountProfile,
  updateAccountName,
  getCurrentUser,
  isEmailVerified,
  changeCloudEmail,
  changeCloudPassword
} from './cloud-auth.js';
import { deleteAccountFlow } from './account-deletion.js';
import { clearActiveDataKey } from './key-manager.js';
import { getSupabaseClient } from './supabase.js';
import { createMonthlyArchive, commitMonthlyArchive } from './storage/cloud-archive.js';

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

/* ---------- cloud archive state ---------- */

let archiveCatalogueLoading = false;

/* ---------- profile editing state ---------- */

let profileEditing = false;
let accountNameEditing = false;
let emailEditing = false;
let passwordEditing = false;
let accountProfileLoading = false;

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

              <label for="setDisplayName">Display name</label>
              <input
                id="setDisplayName"
                type="text"
                value="${esc(auth.displayName || '')}"
                maxlength="80"
                autocomplete="name"
                placeholder="Enter your display name"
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
                ${esc(auth.displayName || 'Your name')}
              </div>
            </div>
          `
      }

    </div>

    <!-- Account -->
    <div class="gt">Account</div>

    <div class="group">
      ${accountNameEditing ? `
        <div class="profile-edit-form">
          <label for="setAccountName">Account name</label>
          <input
            id="setAccountName"
            type="text"
            value="${esc(auth.accountName || auth.name || '')}"
            maxlength="80"
            autocomplete="off"
            placeholder="Enter account name"
            required
          >
          <div class="profile-edit-actions">
            <button type="button" class="lnk" id="cancelAccountName">Cancel</button>
            <button type="button" class="lnk" id="saveAccountName">Save changes</button>
          </div>
        </div>
      ` : `
        <div class="row">
          <span>Account name</span>
          <span>${esc(auth.accountName || auth.name || 'Loading…')}</span>
        </div>
        <div class="row">
          <button class="lnk" id="editAccountName" type="button">Edit account name</button>
        </div>
      `}

      <div class="row">
        <span>Cloud email</span>
        <span>${esc(auth.email || '—')}</span>
      </div>

      <div class="row">
        <span>Verification</span>
        <span>${auth.emailVerified ? 'Verified' : 'Check required'}</span>
      </div>

      <div class="row">
        <button class="lnk" id="editCloudEmail" type="button">Change cloud email</button>
      </div>
      ${emailEditing ? `
        <div class="profile-edit-form">
          <label for="newCloudEmail">New email address</label>
          <input id="newCloudEmail" type="email" autocomplete="email" maxlength="254" placeholder="New email address" required>
          <label for="emailCurrentPassword">Current cloud password</label>
          <input id="emailCurrentPassword" type="password" autocomplete="current-password" placeholder="Confirm current password" required>
          <div class="foot">Supabase will send a verification message. Your account email changes only after the required verification is completed.</div>
          <div class="profile-edit-actions">
            <button type="button" class="lnk" id="cancelCloudEmail">Cancel</button>
            <button type="button" class="lnk" id="saveCloudEmail">Send verification</button>
          </div>
        </div>
      ` : ''}
      <div class="row">
        <button class="lnk" id="editCloudPassword" type="button">Change cloud password</button>
      </div>
      ${passwordEditing ? `
        <div class="profile-edit-form">
          <label for="currentCloudPassword">Current cloud password</label>
          <input id="currentCloudPassword" type="password" autocomplete="current-password" placeholder="Current password" required>
          <label for="newCloudPassword">New cloud password</label>
          <input id="newCloudPassword" type="password" autocomplete="new-password" minlength="8" placeholder="At least 8 characters" required>
          <label for="confirmCloudPassword">Confirm new password</label>
          <input id="confirmCloudPassword" type="password" autocomplete="new-password" minlength="8" placeholder="Confirm new password" required>
          <div class="profile-edit-actions">
            <button type="button" class="lnk" id="cancelCloudPassword">Cancel</button>
            <button type="button" class="lnk" id="saveCloudPassword">Update password</button>
          </div>
        </div>
      ` : ''}

      <div class="row">
        <button class="lnk" id="signOut" type="button">
          Sign out
        </button>
      </div>
    </div>

    <div class="foot">
      Account name is synchronized across your devices. Display name, PIN,
      and biometric unlock belong to this device only. Cloud email and password
      are managed through their secure cloud verification processes. Signing
      out preserves encrypted local data.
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
          ? 'Uses your browser’s platform authenticator. On Android, Chrome may show a passkey setup prompt; the exact biometric experience is controlled by your browser and device.'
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

    <!-- Cloud archives -->
    <div class="gt">Cloud Archives</div>
    <div class="group">
      <div class="feedback-intro">
        <strong>Monthly encrypted archives</strong>
        <small>Archive completed months to private cloud storage. The archive is encrypted with your account key. Creating an archive does not remove or change active transactions.</small>
      </div>
      <label for="archiveMonth">Completed month</label>
      <input id="archiveMonth" type="month" max="${new Date().toISOString().slice(0, 7)}">
      <div class="row">
        <button class="primary" id="createCloudArchive" type="button">Create encrypted archive</button>
      </div>
      <small id="archiveStatus" class="feedback-status" aria-live="polite"></small>
      <div class="foot">Archives are immutable versions. Editing or deleting a transaction from an archived month will require restoring that month first. Active transaction data remains untouched in this stage.</div>
      <div id="archiveCatalogue" class="archive-catalogue" aria-live="polite">Loading archive catalogue…</div>
    </div>

    <!-- Feedback -->
    <div class="gt">Feedback</div>
    <div class="group feedback-group">
      <div class="feedback-intro">
        <strong>Help improve ExpenseTracker</strong>
        <small>Report a problem or share an idea. Please do not include passwords, PINs, or sensitive financial details.</small>
      </div>
      <label for="feedbackCategory">Feedback type</label>
      <select id="feedbackCategory">
        <option value="suggestion">Suggestion</option>
        <option value="bug">Report a problem</option>
      </select>
      <label for="feedbackMessage">Message</label>
      <textarea id="feedbackMessage" maxlength="2000" rows="5" placeholder="Describe your suggestion or the problem you experienced…"></textarea>
      <div class="feedback-submit-row">
        <small id="feedbackCount">0 / 2000</small>
        <button class="primary" id="submitFeedback" type="button">Send feedback</button>
      </div>
      <small id="feedbackStatus" class="feedback-status" aria-live="polite"></small>
    </div>

    <!-- Danger zone -->
    <div class="gt">Danger zone</div>

    <div class="group">
      <div class="row">
        <button class="lnk red" id="deleteAccount" type="button">
          Delete cloud account permanently
        </button>
      </div>
      <div class="row">
        <button class="lnk red" id="wipeData">
          Delete all app data
        </button>
      </div>
    </div>

    <div class="foot">
      Account deletion removes your cloud identity and server data, then clears
      this device. Other devices clear their local encrypted copies when they
      reconnect. Delete all app data only clears this device and does not delete
      your cloud account.
    </div>

    <!-- Developer credits -->
    <footer class="settings-credits">
      <div class="settings-credits-title">ExpenseTracker</div>
      <p>Designed &amp; developed by <strong>Md. Walid Hassan Riyad</strong>.</p>
      <div class="settings-credits-links">
        <a href="https://github.com/im-riyad" target="_blank" rel="noopener noreferrer">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
            <path d="M12 .9a11.1 11.1 0 0 0-3.51 21.63c.55.1.76-.24.76-.54v-2.08c-3.1.67-3.76-1.32-3.76-1.32-.5-1.28-1.23-1.62-1.23-1.62-1.01-.69.08-.68.08-.68 1.12.08 1.71 1.15 1.71 1.15 1 .1.75 2.05 3.6 1.42.1-.72.39-1.22.7-1.5-2.47-.28-5.07-1.24-5.07-5.5 0-1.22.44-2.21 1.15-2.99-.12-.28-.5-1.42.11-2.95 0 0 .94-.3 3.05 1.14a10.6 10.6 0 0 1 5.55 0c2.11-1.44 3.05-1.14 3.05-1.14.61 1.53.23 2.67.11 2.95.72.78 1.15 1.77 1.15 2.99 0 4.27-2.6 5.21-5.08 5.49.4.35.75 1.02.75 2.06v3.06c0 .3.2.65.77.54A11.1 11.1 0 0 0 12 .9Z"/>
          </svg>
          <span>GitHub</span>
        </a>
        <a href="https://walidhassanriyad.swe.bd" target="_blank" rel="noopener noreferrer">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/>
            <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"/>
          </svg>
          <span>Portfolio</span>
        </a>
      </div>
      <small>© ${new Date().getFullYear()} Walid Hassan Riyad</small>
    </footer>
  `;

  void refreshCloudAccountProfile();
  void refreshCloudArchives();
}

/* ---------- synchronized account profile ---------- */

async function refreshCloudAccountProfile() {
  const cloudUserId = state.auth?.cloudUserId;
  if (!cloudUserId || accountProfileLoading) return;

  accountProfileLoading = true;
  try {
    const user = await getCurrentUser();
    if (!user || user.id !== cloudUserId || !isEmailVerified(user)) {
      return;
    }

    let profile = await getAccountProfile(cloudUserId);

    // Backfill only on the original device, where the account name
    // was collected during the verified registration flow.
    if (!profile && (state.auth?.accountName || state.auth?.name)) {
      profile = await ensureAccountProfile(
        cloudUserId,
        state.auth.accountName || state.auth.name
      );
    }

    if (state.auth?.cloudUserId !== cloudUserId) return;

    const changed =
      state.auth.accountName !== profile?.accountName
      || state.auth.name !== profile?.accountName
      || state.auth.email !== user.email
      || state.auth.emailVerified !== true;

    if (profile?.accountName) {
      state.auth.accountName = profile.accountName;
      state.auth.name = profile.accountName;
    }

    state.auth.email = user.email || state.auth.email;
    state.auth.emailVerified = true;

    if (changed) {
      saveAuth();
      if ($('#v-set')) renderSet();
    }
  } catch (error) {
    console.warn('Could not refresh cloud account profile:', error);
  } finally {
    accountProfileLoading = false;
  }
}

/* ---------- cloud archive catalogue ---------- */

async function refreshCloudArchives() {
  const cloudUserId = state.auth?.cloudUserId;
  const catalogue = $('#archiveCatalogue');
  if (!catalogue || !cloudUserId || !state.unlocked || archiveCatalogueLoading) return;

  archiveCatalogueLoading = true;
  try {
    const client = getSupabaseClient();
    const { data, error } = await client.from('archive_manifests')
      .select('id,period,status,record_count,object_bytes,created_at,verified_at')
      .eq('user_id', cloudUserId)
      .order('period', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    if (state.auth?.cloudUserId !== cloudUserId) return;

    const current = $('#archiveCatalogue');
    if (!current) return;
    if (!data?.length) {
      current.textContent = 'No monthly archives yet.';
      return;
    }

    current.innerHTML = data.map(item => {
      const period = String(item.period || '').slice(0, 7);
      const status = esc(item.status || 'unknown');
      const count = Number(item.record_count) || 0;
      const size = Number(item.object_bytes) || 0;
      const sizeLabel = size ? `${(size / 1024).toFixed(1)} KB` : '—';
      const commitAction = item.status === 'verified'
        ? `<button type="button" class="lnk archive-commit-btn" data-archive-id="${esc(item.id)}" data-archive-period="${esc(period)}">Retire active copies</button>`
        : '';
      return `<div class="archive-catalogue-item">
        <div><strong>${esc(period)}</strong><small>${count} records · ${sizeLabel}</small>${commitAction}</div>
        <span class="archive-status archive-status-${status}">${status}</span>
      </div>`;
    }).join('');
  } catch (error) {
    console.warn('Could not load cloud archive catalogue:', error);
    const current = $('#archiveCatalogue');
    if (current) current.textContent = 'Archive catalogue is temporarily unavailable.';
  } finally {
    archiveCatalogueLoading = false;
  }
}

/* ---------- settings actions ---------- */

let initialized = false;

export function setupSettings() {
  if (initialized) return;

  initialized = true;

  /* ---------- preference changes ---------- */

  $('#v-set').addEventListener('input', event => {
    if (event.target.id === 'feedbackMessage') {
      const count = $('#feedbackCount');
      if (count) count.textContent = `${event.target.value.length} / 2000`;
    }
  });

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

        try {
          await disableBiometricUnlock();
          toast('Biometric unlock disabled');
        } catch (error) {
          state.auth = oldAuth;
          saveAuth();
          renderSet();
          toast(error.message || 'Could not disable biometric unlock');
        }
        return;
      }

      if (!state.bioAvail) {
        event.target.checked = false;
        toast('Biometrics are unavailable');
        return;
      }

      try {
        if (!state.auth?.salt || !state.auth?.hash) {
          throw new Error('Local PIN security information is unavailable.');
        }

        const pin = await requestPinWithKeypad({
          pinLength: state.auth.pinLength || 4,
          verify: async submittedPin => {
            const submittedHash = await hashPin(submittedPin, state.auth.salt);
            return submittedHash === state.auth.hash;
          }
        });

        if (pin === null) {
          event.target.checked = false;
          return;
        }

        await enableBiometricUnlock(pin, state.auth.email);

        const oldAuth = { ...state.auth };

        state.auth.bio = true;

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

    if (target.classList.contains('archive-commit-btn')) {
      const archiveId = target.dataset.archiveId || '';
      const period = target.dataset.archivePeriod || '';
      const cloudUserId = state.auth?.cloudUserId;
      const status = $('#archiveStatus');
      if (!state.unlocked || !cloudUserId || !archiveId || !period) {
        toast('Unlock your verified cloud account before committing an archive');
        return;
      }
      const confirmed = await ask(
        `Retire active copies for ${period}?`,
        'This permanently removes the original transaction ciphertext for this month from the active PostgreSQL table after the server rechecks the verified archive. The encrypted archive remains in private cloud storage, and lightweight restoration references are retained. This action cannot be undone directly.',
        [
          CANCEL,
          { label: 'Retire active copies', v: true }
        ]
      );
      if (confirmed !== true) return;
      target.disabled = true;
      if (status) status.textContent = `Rechecking and committing the ${period} archive…`;
      try {
        const result = await commitMonthlyArchive(cloudUserId, archiveId);
        if (status) status.textContent = `Archive committed: ${result.retired_records} active records retired for ${period}.`;
        toast('Archive committed. Active transaction ciphertext was retired.');
        await refreshCloudArchives();
      } catch (error) {
        console.error('Cloud archive commitment failed:', error);
        if (status) status.textContent = error.message || 'Archive commitment was refused safely.';
        toast(error.message || 'Could not commit the archive');
        await refreshCloudArchives();
      } finally {
        target.disabled = false;
      }
      return;
    }

    if (target.id === 'createCloudArchive') {
      const month = $('#archiveMonth')?.value || '';
      const status = $('#archiveStatus');
      const cloudUserId = state.auth?.cloudUserId;
      if (!month) {
        toast('Choose a completed month first');
        $('#archiveMonth')?.focus();
        return;
      }
      if (!state.unlocked || !cloudUserId) {
        toast('Unlock your verified cloud account before creating an archive');
        return;
      }
      target.disabled = true;
      if (status) status.textContent = 'Preparing, encrypting, uploading and verifying archive…';
      try {
        const result = await createMonthlyArchive(cloudUserId, month);
        if (status) status.textContent = `Verified archive created: ${result.recordCount} records, ${(result.objectBytes / 1024).toFixed(1)} KB.`;
        toast('Monthly archive verified. Active transactions were not changed.');
        await refreshCloudArchives();
      } catch (error) {
        console.error('Cloud archive creation failed:', error);
        if (status) status.textContent = error.message || 'Archive creation failed safely.';
        toast(error.message || 'Could not create the cloud archive');
        await refreshCloudArchives();
      } finally {
        target.disabled = false;
      }
      return;
    }

    if (target.id === 'submitFeedback') {
      const category = $('#feedbackCategory')?.value;
      const message = $('#feedbackMessage')?.value.trim() || '';
      const status = $('#feedbackStatus');
      if (!message) {
        toast('Write a message before sending feedback');
        $('#feedbackMessage')?.focus();
        return;
      }
      const userId = state.auth?.cloudUserId;
      if (!userId || !state.unlocked) {
        toast('Your signed-in account could not be verified');
        return;
      }
      target.disabled = true;
      if (status) status.textContent = 'Sending…';
      try {
        const client = getSupabaseClient();
        const { error } = await client.from('user_feedback').insert({ user_id: userId, category, message });
        if (error) throw error;
        $('#feedbackMessage').value = '';
        $('#feedbackCount').textContent = '0 / 2000';
        if (status) status.textContent = 'Thank you. Your feedback was sent.';
        toast('Feedback sent');
      } catch (error) {
        console.error('Feedback submission failed:', error);
        if (status) status.textContent = 'Could not send feedback. Please try again later.';
        toast('Could not send feedback. Your message has not been submitted.');
      } finally {
        target.disabled = false;
      }
      return;
    }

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
        $('#setDisplayName')?.focus();
        break;

      case 'cancelProfile':
        profileEditing = false;
        renderSet();
        break;

      case 'editAccountName':
        accountNameEditing = true;
        renderSet();
        $('#setAccountName')?.focus();
        break;

      case 'cancelAccountName':
        accountNameEditing = false;
        renderSet();
        break;

      case 'editCloudEmail':
        emailEditing = true;
        passwordEditing = false;
        renderSet();
        $('#newCloudEmail')?.focus();
        break;

      case 'cancelCloudEmail':
        emailEditing = false;
        renderSet();
        break;

      case 'saveCloudEmail': {
        const email = $('#newCloudEmail')?.value.trim() || '';
        const currentPassword = $('#emailCurrentPassword')?.value || '';
        if (!email || !currentPassword) {
          toast('Enter the new email and your current password');
          return;
        }

        target.disabled = true;
        try {
          await changeCloudEmail(email, currentPassword);
          emailEditing = false;
          renderSet();
          toast('Verification email sent. Confirm the new address to complete the change.');
        } catch (error) {
          target.disabled = false;
          toast(error.message || 'Could not start the email change');
        }
        break;
      }

      case 'editCloudPassword':
        passwordEditing = true;
        emailEditing = false;
        renderSet();
        $('#currentCloudPassword')?.focus();
        break;

      case 'cancelCloudPassword':
        passwordEditing = false;
        renderSet();
        break;

      case 'saveCloudPassword': {
        const currentPassword = $('#currentCloudPassword')?.value || '';
        const newPassword = $('#newCloudPassword')?.value || '';
        const confirmation = $('#confirmCloudPassword')?.value || '';
        if (!currentPassword || !newPassword || !confirmation) {
          toast('Complete all password fields');
          return;
        }
        if (newPassword.length < 8) {
          toast('New password must be at least 8 characters');
          return;
        }
        if (newPassword !== confirmation) {
          toast('New passwords do not match');
          $('#confirmCloudPassword')?.focus();
          return;
        }

        target.disabled = true;
        try {
          await changeCloudPassword(newPassword, currentPassword);
          passwordEditing = false;
          renderSet();
          toast('Cloud password updated successfully');
        } catch (error) {
          target.disabled = false;
          toast(error.message || 'Could not update cloud password');
        }
        break;
      }

      case 'saveAccountName': {
        const input = $('#setAccountName');
        const accountName = input.value.trim();

        if (!accountName || accountName.length > 80) {
          toast('Enter a valid account name');
          input.focus();
          return;
        }

        const cloudUserId = state.auth?.cloudUserId;
        if (!cloudUserId) {
          toast('Cloud account identity is unavailable');
          return;
        }

        target.disabled = true;
        try {
          const profile = await updateAccountName(cloudUserId, accountName);
          state.auth.accountName = profile.accountName;
          state.auth.name = profile.accountName;

          if (!saveAuth()) {
            toast('Cloud name updated, but this device could not cache it. It will refresh from cloud.');
          } else {
            toast('Account name synchronized');
          }

          accountNameEditing = false;
          renderSet();
        } catch (error) {
          target.disabled = false;
          toast(error.message || 'Could not update account name');
        }
        break;
      }

      case 'saveProfile': {
        const displayNameInput = $('#setDisplayName');
        const displayName = displayNameInput.value.trim();

        if (!displayName || displayName.length > 80) {
          toast('Enter a valid display name');
          displayNameInput.focus();
          return;
        }

        const oldAuth = { ...state.auth };
        state.auth.displayName = displayName;

        if (!saveAuth()) {
          state.auth = oldAuth;
          toast('Could not update profile');
          return;
        }

        profileEditing = false;
        renderSet();
        toast('Display name updated');

        break;
      }

      case 'signOut': {
        const result = await ask(
          'Sign out of ExpenseTracker?',
          'You will return to the sign-in screen. Your encrypted local transactions, account profile, PIN, and recovery material will remain on this device. Signing out does not delete your data.',
          [
            CANCEL,
            {
              label: 'Sign out',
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
          toast('You have been signed out. Your local data is preserved.');
        } catch (error) {
          toast(error.message || 'Could not sign out. Your account remains unchanged.');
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

      /* ---------- permanent cloud account deletion ---------- */

      case 'deleteAccount':
        await deleteAccountFlow();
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

  void refreshCloudAccountProfile();
}
