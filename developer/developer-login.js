'use strict';

const SUPABASE_URL = 'https://ybaqmyftietojhyecdos.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2';

const form = document.getElementById('loginForm');
const emailInput = document.getElementById('email');
const passwordInput = document.getElementById('password');
const submitButton = document.getElementById('submitButton');
const statusBox = document.getElementById('status');
const signOutButton = document.getElementById('signOut');

const supabaseSDK = globalThis.supabase;
if (!supabaseSDK || typeof supabaseSDK.createClient !== 'function') {
  showStatus('The authentication service could not be loaded. Refresh and try again.');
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

function showStatus(message) {
  statusBox.textContent = message;
  statusBox.hidden = false;
}

function setBusy(busy) {
  submitButton.disabled = busy;
  submitButton.textContent = busy ? 'Checking…' : 'Verify developer access';
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!client) return;

  setBusy(true);
  statusBox.hidden = true;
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

    const { data, error } = await client.functions.invoke('developer-api', {
      body: { action: 'check' }
    });

    if (error) {
      await client.auth.signOut();
      throw new Error('The developer authorization service could not verify this account. Please try again.');
    }

    if (data?.ok !== true || data?.isDeveloper !== true) {
      await client.auth.signOut();
      showStatus('Access denied. This account is not authorized for Developer Control Center.');
      return;
    }

    form.hidden = true;
    showStatus('Developer identity verified. Authorization is working. The Feedback Manager and Developer Control Center are not available yet.');
    signOutButton.hidden = false;
  } catch (error) {
    showStatus(error?.message || 'Sign-in failed. Please try again.');
  } finally {
    setBusy(false);
  }
});

signOutButton.addEventListener('click', async () => {
  signOutButton.disabled = true;
  try {
    await client.auth.signOut();
  } finally {
    form.hidden = false;
    signOutButton.hidden = true;
    statusBox.hidden = true;
    signOutButton.disabled = false;
    emailInput.focus();
  }
});
