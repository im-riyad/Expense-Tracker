
'use strict';

import { getSupabaseClient } from './supabase.js';
import { recordSecurityEvent } from './monitoring.js';

/* ---------- helpers ---------- */

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function requireValue(value, message) {
  if (!value) {
    throw new Error(message);
  }

  return value;
}

function emailRedirectUrl() {
  return new URL('./', window.location.href).href;
}

function unwrap(result) {
  if (result.error) {
    throw new Error(result.error.message);
  }

  return result.data;
}

/* ---------- encrypted recovery envelope ---------- */


export async function hasRecoveryEnvelope(userId) {
  requireValue(userId, 'Cloud account identity is required.');

  const result = unwrap(await getSupabaseClient()
    .from('key_envelopes')
    .select('id')
    .eq('user_id', userId)
    .eq('envelope_type', 'recovery')
    .eq('key_version', 1)
    .maybeSingle());

  return Boolean(result);
}



export async function uploadRecoveryEnvelope({ userId, envelope }) {
  requireValue(userId, 'Cloud account identity is required.');
  requireValue(envelope, 'Recovery envelope is required.');

  const client = getSupabaseClient();
  const sessionData = unwrap(await client.auth.getSession());
  const sessionUserId = sessionData.session?.user?.id;

  if (!sessionUserId || sessionUserId !== userId) {
    throw new Error('The active cloud session does not match this recovery envelope.');
  }

  const encryptedKey = JSON.stringify(envelope);
  const table = client.from('key_envelopes');

  async function readExisting() {
    return unwrap(await table
      .select('encrypted_key')
      .eq('user_id', userId)
      .eq('envelope_type', 'recovery')
      .eq('key_version', 1)
      .maybeSingle());
  }

  let existing = await readExisting();

  if (existing) {
    if (existing.encrypted_key !== encryptedKey) {
      throw new Error(
        'A different recovery envelope already exists for this account. It was not overwritten.'
      );
    }

    return true;
  }

  const inserted = await table.insert({
    user_id: userId,
    envelope_type: 'recovery',
    encrypted_key: encryptedKey,
    nonce: null,
    salt: null,
    kdf_parameters: null,
    key_version: 1
  });

  if (!inserted.error) {
    return true;
  }

  // A concurrent/retried insert may have created the unique row.
  existing = await readExisting();

  if (existing && existing.encrypted_key === encryptedKey) {
    return true;
  }

  if (existing) {
    throw new Error(
      'A different recovery envelope already exists for this account. It was not overwritten.'
    );
  }

  throw new Error(inserted.error.message);
}


/* ---------- email-authorized encryption recovery ---------- */

export async function requestRecoveryChallenge() {
  const client = getSupabaseClient();
  const result = await client.functions.invoke('encryption-recovery', {
    body: { action: 'request' }
  });

  if (result.error) {
    let message = result.error.message || 'Could not start encryption recovery.';

    // Supabase wraps non-2xx Edge Function responses in an error object.
    // Read the safe JSON error so the app can show the actual reason.
    try {
      const response = result.error.context;
      if (response && typeof response.json === 'function') {
        const payload = await response.json();
        if (typeof payload?.error === 'string' && payload.error.trim()) {
          message = payload.error.trim();
        }
      }
    } catch {
      // Keep the original SDK message if the response body is unavailable.
    }

    throw new Error(message);
  }

  return result.data;
}

export async function sendRecoveryEmailLink(email, challenge) {
  const normalizedEmail = normalizeEmail(email);
  requireValue(normalizedEmail, 'Email is required.');
  requireValue(challenge, 'Recovery challenge is required.');

  const redirect = new URL(emailRedirectUrl());
  redirect.searchParams.set('recovery_challenge', challenge);

  return unwrap(await getSupabaseClient().auth.signInWithOtp({
    email: normalizedEmail,
    options: {
      shouldCreateUser: false,
      emailRedirectTo: redirect.href
    }
  }));
}

export async function cancelRecoveryChallenge(challenge) {
  requireValue(challenge, 'Recovery challenge is required.');
  const result = await getSupabaseClient().functions.invoke('encryption-recovery', {
    body: { action: 'cancel', token: challenge }
  });

  if (result.error) {
    throw new Error(result.error.message || 'Could not cancel the unused recovery challenge.');
  }

  return result.data;
}

export async function redeemRecoveryChallenge(challenge) {
  requireValue(challenge, 'Recovery challenge is required.');

  const client = getSupabaseClient();
  const sessionData = unwrap(await client.auth.getSession());
  const accessToken = sessionData.session?.access_token;

  requireValue(accessToken, 'Your cloud session expired. Sign in and request a new recovery email.');

  const response = await fetch(
    'https://ybaqmyftietojhyecdos.supabase.co/functions/v1/encryption-recovery',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': 'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify({ action: 'redeem', token: challenge })
    }
  );

  const responseText = await response.text();
  let payload = null;

  try {
    payload = responseText ? JSON.parse(responseText) : null;
  } catch {
    throw new Error(`Recovery service returned an unreadable response (HTTP ${response.status}).`);
  }

  if (!response.ok) {
    const message = typeof payload?.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : `Recovery service rejected the request (HTTP ${response.status}).`;
    throw new Error(message);
  }

  return payload;
}

/* ---------- existing-device forgotten-PIN recovery ---------- */

export async function redeemExistingDeviceKeyWithPassword(password, expectedUserId, expectedEmail) {
  requireValue(password, 'Enter your cloud password.');
  requireValue(expectedUserId, 'The local cloud account identity is missing.');
  const normalizedEmail = normalizeEmail(expectedEmail);
  requireValue(normalizedEmail, 'The local cloud email is unavailable.');

  const client = getSupabaseClient();
  // Authenticate directly with the supplied password. This also works when
  // the previous cloud session expired or was revoked after a password change.
  const signedIn = unwrap(await client.auth.signInWithPassword({
    email: normalizedEmail,
    password
  }));

  if (
    !signedIn.user
    || signedIn.user.id !== expectedUserId
    || normalizeEmail(signedIn.user.email) !== normalizedEmail
    || !isEmailVerified(signedIn.user)
  ) {
    throw new Error('Cloud password authentication did not match this verified device account.');
  }

  const accessToken = signedIn.session?.access_token;
  requireValue(accessToken, 'Cloud password authentication did not create an active session.');

  const response = await fetch(
    'https://ybaqmyftietojhyecdos.supabase.co/functions/v1/encryption-recovery',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': 'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2',
        'Authorization': `Bearer ${accessToken}`
      },
      body: JSON.stringify({ action: 'redeem_password' })
    }
  );

  const responseText = await response.text();
  let payload = null;
  try {
    payload = responseText ? JSON.parse(responseText) : null;
  } catch {
    throw new Error(`Recovery service returned an unreadable response (HTTP ${response.status}).`);
  }

  if (!response.ok) {
    throw new Error(
      typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : `Recovery service rejected the request (HTTP ${response.status}).`
    );
  }

  if (payload?.ok !== true || typeof payload.dataKey !== 'string' || payload.keyVersion !== 1) {
    throw new Error('The recovery service returned an unsupported encryption key.');
  }

  return payload;
}

/* ---------- account registration ---------- */

export async function signUp({ email, password }) {
  const normalizedEmail = normalizeEmail(email);

  requireValue(normalizedEmail, 'Email is required.');
  requireValue(password, 'Password is required.');

  return unwrap(
    await getSupabaseClient().auth.signUp({
      email: normalizedEmail,
      password,
      options: {
        emailRedirectTo: emailRedirectUrl()
      }
    })
  );
}

/* ---------- account login ---------- */

export async function signIn({ email, password }) {
  const normalizedEmail = normalizeEmail(email);

  requireValue(normalizedEmail, 'Email is required.');
  requireValue(password, 'Password is required.');

  try {
    const result = unwrap(await getSupabaseClient().auth.signInWithPassword({
      email: normalizedEmail, password
    }));
    void recordSecurityEvent('cloud_sign_in_succeeded', 'cloud_auth');
    return result;
  } catch (error) {
    // A failure is reportable only if a valid session still exists.
    void recordSecurityEvent('cloud_sign_in_failed', 'cloud_auth');
    throw error;
  }
}

/* ---------- session and identity ---------- */

export async function getSession() {
  const data = unwrap(
    await getSupabaseClient().auth.getSession()
  );

  return data.session;
}

export async function getCurrentUser() {
  // Use the locally available authenticated session user. This also
  // treats signed-out or expired sessions as a normal null result.
  const session = await getSession();
  return session?.user || null;
}

export function isEmailVerified(user) {
  return Boolean(
    user?.email_confirmed_at ||
    user?.confirmed_at
  );
}

/* ---------- email verification ---------- */

export async function resendVerification(email) {
  const normalizedEmail = normalizeEmail(email);

  requireValue(normalizedEmail, 'Email is required.');

  return unwrap(
    await getSupabaseClient().auth.resend({
      type: 'signup',
      email: normalizedEmail,
      options: {
        emailRedirectTo: emailRedirectUrl()
      }
    })
  );
}

/* ---------- cloud account profile ---------- */

export async function getAccountProfile(userId) {
  requireValue(userId, 'Cloud account identity is required.');

  const client = getSupabaseClient();
  const userData = unwrap(await client.auth.getUser());

  if (!userData.user || userData.user.id !== userId) {
    throw new Error('The active cloud account does not match this profile.');
  }

  const row = unwrap(await client
    .from('account_profiles')
    .select('account_name')
    .eq('user_id', userId)
    .maybeSingle());

  return row ? { accountName: row.account_name } : null;
}

export async function ensureAccountProfile(userId, accountName) {
  requireValue(userId, 'Cloud account identity is required.');

  const client = getSupabaseClient();
  const userData = unwrap(await client.auth.getUser());

  if (!userData.user || userData.user.id !== userId) {
    throw new Error('The active cloud account does not match this profile.');
  }

  const existing = await getAccountProfile(userId);
  if (existing) return existing;

  const normalizedName = String(accountName || '').trim();
  if (!normalizedName || normalizedName.length > 80) {
    throw new Error('A valid account name is required to initialize the cloud profile.');
  }

  const inserted = await client
    .from('account_profiles')
    .insert({
      user_id: userId,
      account_name: normalizedName
    });

  if (!inserted.error) {
    return { accountName: normalizedName };
  }

  // If another device created the row at the same time, use that row.
  if (inserted.error.code === '23505') {
    const racedProfile = await getAccountProfile(userId);
    if (racedProfile) return racedProfile;
  }

  throw new Error(inserted.error.message);
}

export async function updateAccountName(userId, accountName) {
  requireValue(userId, 'Cloud account identity is required.');

  const normalizedName = String(accountName || '').trim();
  if (!normalizedName || normalizedName.length > 80) {
    throw new Error('Account name must contain between 1 and 80 characters.');
  }

  const client = getSupabaseClient();
  const userData = unwrap(await client.auth.getUser());

  if (!userData.user || userData.user.id !== userId) {
    throw new Error('The active cloud account does not match this profile.');
  }

  const row = unwrap(await client
    .from('account_profiles')
    .update({ account_name: normalizedName })
    .eq('user_id', userId)
    .select('account_name')
    .single());

  return { accountName: row.account_name };
}

/* ---------- account management ---------- */

async function reauthenticateCloudAccount(currentPassword) {
  requireValue(currentPassword, 'Enter your current cloud password.');

  const client = getSupabaseClient();
  const { user } = unwrap(await client.auth.getUser());

  requireValue(user?.email, 'The signed-in cloud email is unavailable.');
  requireValue(isEmailVerified(user), 'Verify your cloud email before changing account credentials.');

  // Reauthenticate before allowing a sensitive credential change.
  unwrap(await client.auth.signInWithPassword({
    email: user.email,
    password: currentPassword
  }));

  return user;
}

export async function changeCloudEmail(email, currentPassword) {
  const normalizedEmail = normalizeEmail(email);

  requireValue(normalizedEmail, 'Email is required.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new Error('Enter a valid email address.');
  }

  const user = await reauthenticateCloudAccount(currentPassword);
  if (normalizeEmail(user.email) === normalizedEmail) {
    throw new Error('That is already your current cloud email.');
  }

  // Supabase sends its configured verification message. The app does not
  // replace the displayed email until Supabase confirms the address change.
  return unwrap(await getSupabaseClient().auth.updateUser({
    email: normalizedEmail
  }));
}

export async function changeCloudPassword(password, currentPassword) {
  requireValue(password, 'New password is required.');
  if (password.length < 8) {
    throw new Error('Your new password must be at least 8 characters.');
  }

  await reauthenticateCloudAccount(currentPassword);

  const result = unwrap(await getSupabaseClient().auth.updateUser({ password }));
  void recordSecurityEvent('cloud_password_changed', 'cloud_auth');
  return result;
}

/* ---------- password reset ---------- */

export async function requestCloudPasswordReset(email) {
  const normalizedEmail = normalizeEmail(email);

  requireValue(normalizedEmail, 'Email is required.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new Error('Enter a valid email address.');
  }

  const redirect = new URL(emailRedirectUrl());
  redirect.searchParams.set('password_recovery', '1');

  const result = unwrap(await getSupabaseClient().auth.resetPasswordForEmail(
    normalizedEmail, { redirectTo: redirect.href }
  ));
  void recordSecurityEvent('password_reset_requested', 'cloud_auth');
  return result;
}

export async function completeCloudPasswordReset(password) {
  requireValue(password, 'New password is required.');
  if (password.length < 8) {
    throw new Error('Your new password must be at least 8 characters.');
  }

  const client = getSupabaseClient();
  const { session } = unwrap(await client.auth.getSession());
  requireValue(session?.user?.id, 'The password-reset session is missing or expired. Request a new reset email.');

  const { user } = unwrap(await client.auth.getUser());
  requireValue(user && isEmailVerified(user), 'A verified password-reset session is required.');

  const result = unwrap(await client.auth.updateUser({ password }));
  void recordSecurityEvent('password_reset_completed', 'cloud_auth');
  return result;
}

/* ---------- session management ---------- */

export async function signOut() {
  return unwrap(
    await getSupabaseClient().auth.signOut({
      scope: 'local'
    })
  );
}

export function onAuthStateChange(callback) {
  const { data, error } =
    getSupabaseClient().auth.onAuthStateChange(callback);

  if (error) {
    throw new Error(error.message);
  }

  return data.subscription;
}


/* ---------- permanent cloud account deletion ---------- */

export async function deleteCloudAccount(password, expectedUserId, expectedEmail) {
  requireValue(password, 'Enter your cloud password.');
  requireValue(expectedUserId, 'The linked cloud account identity is unavailable.');
  const email = normalizeEmail(expectedEmail);
  requireValue(email, 'The linked cloud email is unavailable.');

  const client = getSupabaseClient();
  const signedIn = unwrap(await client.auth.signInWithPassword({ email, password }));
  if (
    !signedIn.user ||
    signedIn.user.id !== expectedUserId ||
    normalizeEmail(signedIn.user.email) !== email ||
    !isEmailVerified(signedIn.user)
  ) {
    throw new Error('Cloud password authentication did not match this verified account.');
  }

  const response = await fetch(
    'https://ybaqmyftietojhyecdos.supabase.co/functions/v1/delete-account',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': 'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2',
        'Authorization': `Bearer ${signedIn.session.access_token}`
      },
      body: JSON.stringify({ action: 'delete' })
    }
  );

  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true || payload?.deleted !== true) {
    throw new Error(
      typeof payload?.error === 'string'
        ? payload.error
        : `Account deletion service failed (HTTP ${response.status}). Local data was preserved.`
    );
  }

  // Auth user has already been deleted server-side. Clear the local SDK session.
  await client.auth.signOut({ scope: 'local' }).catch(() => {});
  return true;
}

export async function wasCloudAccountDeleted(userId) {
  if (!userId) return false;
  const response = await fetch(
    'https://ybaqmyftietojhyecdos.supabase.co/functions/v1/delete-account',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': 'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2'
      },
      body: JSON.stringify({ action: 'status', userId })
    }
  );

  if (!response.ok) throw new Error('Could not verify account deletion status.');
  const payload = await response.json();
  return payload?.ok === true && payload.deleted === true;
}
