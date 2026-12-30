'use strict';

const SUPABASE_URL = 'https://ybaqmyftietojhyecdos.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2';
const PAGE_SIZE = 50;

const $ = id => document.getElementById(id);
const loginCard = $('loginCard');
const app = $('app');
const form = $('loginForm');
const emailInput = $('email');
const passwordInput = $('password');
const submitButton = $('submitButton');
const loginStatus = $('loginStatus');
const signOutButton = $('signOut');
const appStatus = $('appStatus');
const feedbackList = $('feedbackList');
const feedbackDetail = $('feedbackDetail');

const supabaseSDK = globalThis.supabase;
if (!supabaseSDK || typeof supabaseSDK.createClient !== 'function') {
  showLoginStatus('The authentication service could not be loaded. Refresh and try again.');
  submitButton.disabled = true;
}

const client = supabaseSDK?.createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
      flowType: 'pkce'
    }
  }
);

let selectedFeedbackId = null;
let feedbackOffset = 0;
let totalFeedback = 0;
let currentItems = [];

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function formatDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Date unavailable';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit'
  }).format(date);
}

function showLoginStatus(message) {
  loginStatus.textContent = message;
  loginStatus.hidden = false;
}

function showAppStatus(message, isError = false) {
  appStatus.textContent = message;
  appStatus.hidden = !message;
  appStatus.style.background = isError ? '#fff1f2' : '#eef2ff';
  appStatus.style.color = isError ? '#9f1239' : '#3730a3';
}

function setBusy(busy) {
  submitButton.disabled = busy;
  submitButton.textContent = busy ? 'Checking…' : 'Verify developer access';
}

async function api(action, extra = {}) {
  const { data, error } = await client.functions.invoke('developer-api', {
    body: { action, ...extra }
  });
  if (error) throw new Error('Developer API request failed. Please sign in again or refresh.');
  if (!data?.ok) throw new Error(data?.error || 'The developer request could not be completed.');
  return data;
}

async function loadOverview() {
  const status = $('overviewStatus');
  status.hidden = true;
  try {
    const data = await api('dashboard_overview');
    const m = data.metrics;
    $('metricUsers').textContent = m.registeredUsers == null ? '—' : Number(m.registeredUsers).toLocaleString();
    $('metricFeedback').textContent = Number(m.totalFeedback).toLocaleString();
    $('metricNewFeedback').textContent = Number(m.newFeedback).toLocaleString();
    $('metricBugs').textContent = Number(m.bugReports).toLocaleString();
    $('metricRecords').textContent = m.encryptedRecords == null ? '—' : Number(m.encryptedRecords).toLocaleString();
    if (data.warnings?.length) {
      status.textContent = 'Some metrics could not be loaded: ' + data.warnings.map(item => {
        const detail = item.error?.code || item.error?.message || 'Unknown server error';
        return item.metric + ' (' + detail + ')';
      }).join('; ');
      status.hidden = false;
      status.style.background = '#fff7ed';
      status.style.color = '#9a3412';
    }
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
    status.style.background = '#fff1f2';
    status.style.color = '#9f1239';
  }
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unavailable';
  if (bytes === 0) return '0 bytes';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const amount = bytes / (1024 ** index);
  return amount.toFixed(index === 0 ? 0 : 2) + ' ' + units[index];
}

async function loadCloudStorage() {
  const status = $('cloudStorageStatus');
  status.hidden = true;
  try {
    const data = await api('cloud_storage_metrics');
    const m = data.metrics;
    $('cloudDatabaseSize').textContent = formatBytes(m.databaseSizeBytes);
    $('cloudRecordsSize').textContent = formatBytes(m.encryptedRecordsSizeBytes);
    $('cloudObjectCount').textContent = Number(m.storageObjectsCount).toLocaleString();
    $('cloudObjectSize').textContent = formatBytes(m.storageObjectsSizeBytes);
    $('cloudMeasuredAt').textContent = 'Measured ' + formatDate(data.measuredAt);
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
    status.style.background = '#fff1f2';
    status.style.color = '#9f1239';
  }
}

async function loadMonitoring() {
  const status = $('monitoringStatus');
  status.hidden = true;
  try {
    const data = await api('monitoring_data');
    const m = data.metrics;
    $('monitor24h').textContent = Number(m.last24h).toLocaleString();
    $('monitor7d').textContent = Number(m.last7d).toLocaleString();
    $('monitorRuntime').textContent = Number(m.runtimeErrors).toLocaleString();
    $('monitorRejections').textContent = Number(m.unhandledRejections).toLocaleString();
    $('monitorSync').textContent = Number(m.syncFailures).toLocaleString();
    const events = data.events || [];
    $('monitoringEvents').innerHTML = events.length ? events.map(item => {
      const labels = {
        runtime_error: 'JavaScript runtime error',
        unhandled_rejection: 'Unhandled promise rejection',
        sync_failure: 'Cloud sync failure',
        service_worker_failure: 'Service-worker failure'
      };
      return '<div class="feedback-item"><div class="item-top"><strong>' +
        escapeHTML(labels[item.event_type] || item.event_type) +
        '</strong><span class="pill">' + escapeHTML(item.app_version) + '</span></div>' +
        '<div class="item-meta"><span>' + escapeHTML(item.browser_family) +
        '</span><span>' + escapeHTML(item.device_type) +
        '</span><span>' + escapeHTML(item.error_name || 'No error class') +
        '</span><span>' + escapeHTML(formatDate(item.created_at)) +
        '</span></div></div>';
    }).join('') : '<div class="empty">No operational events have been recorded yet.</div>';
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
    status.style.background = '#fff1f2';
    status.style.color = '#9f1239';
  }
}

async function loadUserAnalytics() {
  const status = $('userAnalyticsStatus');
  status.hidden = true;
  try {
    const data = await api('user_account_analytics');
    const m = data.metrics;
    $('analyticsRegistered').textContent = Number(m.registeredUsers).toLocaleString();
    $('analyticsActive7d').textContent = Number(m.activeAccounts7d).toLocaleString();
    $('analyticsActive30d').textContent = Number(m.activeAccounts30d).toLocaleString();
    $('analyticsSessions').textContent = Number(m.sessions30d).toLocaleString();
    $('analyticsDeleted').textContent = Number(m.deletedAccounts30d).toLocaleString();
    $('analyticsFeatures').textContent = Number(m.featureEvents30d).toLocaleString();

    const renderBars = (items, targetId, emptyText) => {
      const target = $(targetId);
      if (!items?.length) {
        target.innerHTML = '<div class="empty">' + escapeHTML(emptyText) + '</div>';
        return;
      }
      const max = Math.max(...items.map(item => Number(item.count) || 0), 1);
      target.innerHTML = items.map(item => {
        const label = escapeHTML(item.name);
        const count = Number(item.count) || 0;
        const width = Math.max(2, Math.round(count / max * 100));
        return '<div class="analytics-row"><div class="analytics-label"><span>' + label +
          '</span><strong>' + count.toLocaleString() + '</strong></div><div class="analytics-track"><i style="width:' +
          width + '%"></i></div></div>';
      }).join('');
    };

    renderBars(data.browsers, 'analyticsBrowsers', 'No app sessions recorded in the last 30 days.');
    renderBars(data.devices, 'analyticsDevices', 'No device data recorded in the last 30 days.');
    renderBars(data.features, 'analyticsFeatureUsage', 'No feature usage recorded in the last 30 days.');
    renderBars(data.registrationsByDay.filter(item => item.count), 'analyticsRegistrations', 'No registrations in the last 30 days.');
    renderBars(data.sessionsByDay.filter(item => item.count), 'analyticsDailySessions', 'No sessions in the last 30 days.');
    $('analyticsMeasuredAt').textContent = 'Measured ' + formatDate(new Date().toISOString()) +
      ' · Activity window: last 30 days';
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
    status.style.background = '#fff1f2';
    status.style.color = '#9f1239';
  }
}

function activateSection(sectionId) {
  ['overviewSection', 'feedbackSection', 'monitoringSection', 'cloudStorageSection', 'userAnalyticsSection'].forEach(id => {
    $(id).hidden = id !== sectionId;
  });
  document.querySelectorAll('.nav-button').forEach(button => {
    button.classList.toggle('active', button.dataset.section === sectionId);
  });
  if (sectionId === 'overviewSection') loadOverview();
  if (sectionId === 'feedbackSection') loadFeedback().catch(error => showAppStatus(error.message, true));
  if (sectionId === 'monitoringSection') loadMonitoring();
  if (sectionId === 'cloudStorageSection') loadCloudStorage();
  if (sectionId === 'userAnalyticsSection') loadUserAnalytics();
}

function renderFeedbackItems(items, append = false) {
  const markup = items.map(item => {
    const active = item.id === selectedFeedbackId ? ' active' : '';
    return `<button type="button" class="feedback-item${active}" data-feedback-id="${item.id}">
      <div class="item-top"><strong>#${item.id} · ${escapeHTML(item.category === 'bug' ? 'Problem report' : 'Suggestion')}</strong><span class="pill">${escapeHTML(item.status)}</span></div>
      <p class="preview">${escapeHTML(item.message)}</p>
      <div class="item-meta"><span class="pill ${escapeHTML(item.category)}">${escapeHTML(item.category)}</span><span>Priority: ${escapeHTML(item.priority)}</span><span>${escapeHTML(formatDate(item.created_at))}</span></div>
    </button>`;
  }).join('');

  if (append) {
    if (feedbackOffset === 0) feedbackList.innerHTML = '';
    feedbackList.insertAdjacentHTML('beforeend', markup);
  } else {
    feedbackList.innerHTML = markup || '<div class="empty">No feedback matches these filters.</div>';
  }

  $('resultCount').textContent = `${totalFeedback} total`;
  $('pageInfo').textContent = currentItems.length ? `Showing ${currentItems.length} of ${totalFeedback}` : '';
  $('loadMore').hidden = feedbackOffset + PAGE_SIZE >= totalFeedback;
}

async function loadFeedback({ append = false } = {}) {
  if (!append) {
    feedbackOffset = 0;
    currentItems = [];
    feedbackList.innerHTML = '<div class="empty">Loading feedback…</div>';
  }
  const data = await api('feedback_list', {
    limit: PAGE_SIZE,
    offset: feedbackOffset,
    status: $('statusFilter').value || undefined,
    category: $('categoryFilter').value || undefined
  });
  totalFeedback = data.total;
  currentItems = append ? [...currentItems, ...data.items] : data.items;
  renderFeedbackItems(data.items, append);
  feedbackOffset += data.items.length;
  if (selectedFeedbackId && !currentItems.some(item => item.id === selectedFeedbackId)) {
    selectedFeedbackId = null;
    feedbackDetail.innerHTML = '<div class="empty">Select a submission to review its details.</div>';
    $('selectedId').textContent = 'No selection';
  }
}

function renderDetail(data) {
  const item = data.feedback;
  selectedFeedbackId = item.id;
  $('selectedId').textContent = `#${item.id}`;
  feedbackDetail.innerHTML = `
    <div class="detail-title-row"><div><div class="eyebrow">${escapeHTML(item.category === 'bug' ? 'Problem report' : 'Suggestion')}</div><h2>Submission #${item.id}</h2></div><span class="pill ${escapeHTML(item.category)}">${escapeHTML(item.category)}</span></div>
    <div class="item-meta"><span>Submitted ${escapeHTML(formatDate(item.created_at))}</span><span>Updated ${escapeHTML(formatDate(item.updated_at))}</span></div>
    <div class="detail-message">${escapeHTML(item.message)}</div>
    <div class="controls">
      <div><label for="detailStatus">Status</label><select id="detailStatus">
        ${['new','reviewing','planned','resolved','closed'].map(v => `<option value="${v}" ${item.status === v ? 'selected' : ''}>${v[0].toUpperCase()+v.slice(1)}</option>`).join('')}
      </select></div>
      <div><label for="detailPriority">Priority</label><select id="detailPriority">
        ${['low','normal','high','urgent'].map(v => `<option value="${v}" ${item.priority === v ? 'selected' : ''}>${v[0].toUpperCase()+v.slice(1)}</option>`).join('')}
      </select></div>
    </div>
    <button class="btn primary" id="saveFeedback" type="button">Save changes</button>
    <div class="section"><div class="section-head"><h3>Private developer notes</h3><span class="count">Only visible here</span></div>
      <form class="note-form" id="noteForm"><textarea id="noteText" maxlength="4000" placeholder="Add an internal note…" required></textarea><button class="btn" type="submit">Add private note</button></form>
      <div id="notesList">${data.notes.length ? data.notes.map(note => `<article class="note"><small>${escapeHTML(formatDate(note.created_at))}</small><p>${escapeHTML(note.note)}</p></article>`).join('') : '<div class="empty">No private notes yet.</div>'}</div>
    </div>
    <div class="section"><div class="section-head"><h3>Activity history</h3></div>
      <div id="eventsList">${data.events.length ? data.events.map(event => `<article class="event"><small>${escapeHTML(formatDate(event.created_at))}</small><p>${escapeHTML(event.event_type.replaceAll('_',' '))}${event.old_value ? `: ${escapeHTML(event.old_value)} → ${escapeHTML(event.new_value)}` : event.new_value ? `: ${escapeHTML(event.new_value)}` : ''}</p></article>`).join('') : '<div class="empty">No changes recorded yet.</div>'}</div>
    </div>`;

  $('saveFeedback').addEventListener('click', saveFeedbackChanges);
  $('noteForm').addEventListener('submit', addPrivateNote);
}

async function openFeedback(id) {
  selectedFeedbackId = Number(id);
  document.querySelectorAll('.feedback-item').forEach(button => {
    button.classList.toggle('active', Number(button.dataset.feedbackId) === selectedFeedbackId);
  });
  feedbackDetail.innerHTML = '<div class="empty">Loading submission…</div>';
  $('selectedId').textContent = `#${selectedFeedbackId}`;
  try {
    const data = await api('feedback_get', { feedbackId: selectedFeedbackId });
    renderDetail(data);
    document.querySelectorAll('.feedback-item').forEach(button => {
      button.classList.toggle('active', Number(button.dataset.feedbackId) === selectedFeedbackId);
    });
  } catch (error) {
    feedbackDetail.innerHTML = `<div class="empty">${escapeHTML(error.message)}</div>`;
  }
}

async function saveFeedbackChanges() {
  const button = $('saveFeedback');
  button.disabled = true;
  try {
    await api('feedback_update', {
      feedbackId: selectedFeedbackId,
      status: $('detailStatus').value,
      priority: $('detailPriority').value
    });
    showAppStatus('Feedback updated.');
    await Promise.all([loadFeedback(), openFeedback(selectedFeedbackId)]);
  } catch (error) {
    showAppStatus(error.message, true);
  } finally {
    if ($('saveFeedback')) $('saveFeedback').disabled = false;
  }
}

async function addPrivateNote(event) {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  const note = $('noteText').value.trim();
  if (!note) return;
  button.disabled = true;
  try {
    await api('feedback_add_note', { feedbackId: selectedFeedbackId, note });
    showAppStatus('Private note added.');
    await openFeedback(selectedFeedbackId);
  } catch (error) {
    showAppStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
}

document.querySelectorAll('.nav-button').forEach(button => {
  button.addEventListener('click', () => activateSection(button.dataset.section));
});
$('refreshOverview').addEventListener('click', loadOverview);
$('refreshMonitoring').addEventListener('click', loadMonitoring);
$('refreshCloudStorage').addEventListener('click', loadCloudStorage);
$('refreshUserAnalytics').addEventListener('click', loadUserAnalytics);

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!client) return;
  setBusy(true);
  loginStatus.hidden = true;
  signOutButton.hidden = true;

  try {
    const email = emailInput.value.trim().toLowerCase();
    const password = passwordInput.value;
    const { data: authData, error: authError } =
      await client.auth.signInWithPassword({ email, password });
    passwordInput.value = '';

    if (authError) throw authError;
    if (!authData.user || !authData.session) {
      throw new Error('Supabase did not return an authenticated session.');
    }
    if (!authData.user.email_confirmed_at) {
      await client.auth.signOut();
      throw new Error('This account has not completed email verification.');
    }

    const check = await api('check');
    if (check.isDeveloper !== true) {
      await client.auth.signOut();
      throw new Error('Access denied. This account is not authorized for Developer Control Center.');
    }

    loginCard.hidden = true;
    app.hidden = false;
    signOutButton.hidden = false;
    activateSection("overviewSection");
  } catch (error) {
    await client?.auth.signOut();
    showLoginStatus(error?.message || 'Sign-in failed. Please try again.');
  } finally {
    setBusy(false);
  }
});

signOutButton.addEventListener('click', async () => {
  signOutButton.disabled = true;
  try {
    await client.auth.signOut();
  } finally {
    app.hidden = true;
    loginCard.hidden = false;
    signOutButton.hidden = true;
    loginStatus.hidden = true;
    feedbackDetail.innerHTML = '<div class="empty">Select a submission to review its details.</div>';
    emailInput.focus();
    signOutButton.disabled = false;
  }
});

feedbackList.addEventListener('click', event => {
  const button = event.target.closest('[data-feedback-id]');
  if (button) openFeedback(button.dataset.feedbackId);
});

$('refresh').addEventListener('click', async () => {
  try {
    await loadFeedback();
    showAppStatus('Feedback list refreshed.');
  } catch (error) {
    showAppStatus(error.message, true);
  }
});

$('statusFilter').addEventListener('change', async () => {
  try { await loadFeedback(); } catch (error) { showAppStatus(error.message, true); }
});
$('categoryFilter').addEventListener('change', async () => {
  try { await loadFeedback(); } catch (error) { showAppStatus(error.message, true); }
});
$('search').addEventListener('input', () => {
  const term = $('search').value.trim().toLowerCase();
  const filtered = currentItems.filter(item => item.message.toLowerCase().includes(term));
  renderFeedbackItems(filtered, false);
});
$('loadMore').addEventListener('click', async () => {
  try { await loadFeedback({ append: true }); } catch (error) { showAppStatus(error.message, true); }
});
