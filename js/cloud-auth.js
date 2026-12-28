
'use strict';

import { getSupabaseClient } from './supabase.js';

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

  return unwrap(
    await getSupabaseClient().auth.signInWithPassword({
      email: normalizedEmail,
      password
    })
  );
}

/* ---------- session and identity ---------- */

export async function getSession() {
  const data = unwrap(
    await getSupabaseClient().auth.getSession()
  );

  return data.session;
}

export async function getCurrentUser() {
  const data = unwrap(
    await getSupabaseClient().auth.getUser()
  );

  return data.user;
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

/* ---------- account management ---------- */

export async function changeCloudEmail(email) {
  const normalizedEmail = normalizeEmail(email);

  requireValue(normalizedEmail, 'Email is required.');

  return unwrap(
    await getSupabaseClient().auth.updateUser({
      email: normalizedEmail
    })
  );
}

export async function changeCloudPassword(password) {
  requireValue(password, 'New password is required.');

  return unwrap(
    await getSupabaseClient().auth.updateUser({
      password
    })
  );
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
