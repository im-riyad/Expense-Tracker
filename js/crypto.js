'use strict';

import { state } from './core.js';

/* ---------- encoding helpers ---------- */

const enc = new TextEncoder();

export const b64 = buffer =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)));

export const unb64 = value =>
  Uint8Array.from(atob(value), char => char.charCodeAt(0));

export const rnd = length =>
  crypto.getRandomValues(new Uint8Array(length));

/* ---------- secure crypto ---------- */

export function hasSecureCrypto() {
  return !!(
    window.isSecureContext
    && window.crypto
    && crypto.subtle
  );
}

export async function hashPin(pin, salt) {
  if (!hasSecureCrypto()) {
    throw new Error(
      'Secure PIN protection requires HTTPS or localhost.'
    );
  }

  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2',
    salt: unb64(salt),
    iterations: 150000,
    hash: 'SHA-256'
  }, key, 256);

  return b64(bits);
}

/* ---------- biometric support ---------- */

export async function bioSupported() {
  try {
    return !!(
      window.isSecureContext
      && window.PublicKeyCredential
      && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
    );
  } catch {
    return false;
  }
}

export async function bioRegister(email) {
  const credential = await navigator.credentials.create({
    publicKey: {
      challenge: rnd(32),

      rp: {
        name: 'Expense Tracker'
      },

      user: {
        id: rnd(16),
        name: email,
        displayName: email
      },

      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 }
      ],

      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'discouraged'
      },

      timeout: 60000,
      attestation: 'none'
    }
  });

  return b64(credential.rawId);
}

export async function bioAuth() {
  if (!state.auth?.bio) {
    throw new Error('No biometric credential is registered.');
  }

  await navigator.credentials.get({
    publicKey: {
      challenge: rnd(32),

      allowCredentials: [{
        type: 'public-key',
        id: unb64(state.auth.bio),
        transports: ['internal']
      }],

      userVerification: 'required',
      timeout: 60000
    }
  });
}
