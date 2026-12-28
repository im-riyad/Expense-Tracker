
'use strict';

import { state } from './core.js';

/* ---------- encoding helpers ---------- */

const enc = new TextEncoder();
const dec = new TextDecoder();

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

function requireSecureCrypto() {
  if (!hasSecureCrypto()) {
    throw new Error(
      'Secure encryption requires HTTPS or localhost.'
    );
  }
}

/* ---------- PIN verification ---------- */

export async function hashPin(pin, salt) {
  requireSecureCrypto();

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

/* ---------- encryption key management ---------- */

/**
 * Generates a cryptographically secure AES-256 key.
 * The key is non-extractable by default.
 */
export async function generateDataKey() {
  requireSecureCrypto();

  return crypto.subtle.generateKey(
    {
      name: 'AES-GCM',
      length: 256
    },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Imports a raw 256-bit AES key.
 * Use extractable=true only when explicitly required
 * for a controlled key-wrapping operation.
 */
export async function importDataKey(rawKey, extractable = false) {
  requireSecureCrypto();

  const bytes = rawKey instanceof Uint8Array
    ? rawKey
    : unb64(rawKey);

  if (bytes.length !== 32) {
    throw new Error('An AES-256 key must be exactly 32 bytes.');
  }

  return crypto.subtle.importKey(
    'raw',
    bytes,
    {
      name: 'AES-GCM'
    },
    extractable,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts a string or JSON-compatible value.
 * Returns the IV and ciphertext as Base64.
 */
export async function encryptData(value, key) {
  requireSecureCrypto();

  if (!key || key.algorithm?.name !== 'AES-GCM') {
    throw new Error('A valid AES-GCM key is required.');
  }

  const iv = rnd(12);

  const plaintext = enc.encode(
    typeof value === 'string'
      ? value
      : JSON.stringify(value)
  );

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      tagLength: 128
    },
    key,
    plaintext
  );

  return {
    version: 1,
    algorithm: 'AES-256-GCM',
    iv: b64(iv),
    ciphertext: b64(ciphertext)
  };
}

/**
 * Decrypts an encrypted record.
 * Set parseJSON=true for JSON payloads.
 */
export async function decryptData(
  encrypted,
  key,
  parseJSON = true
) {
  requireSecureCrypto();

  if (!encrypted || encrypted.algorithm !== 'AES-256-GCM') {
    throw new Error('Unsupported encrypted data format.');
  }

  if (encrypted.version !== 1) {
    throw new Error('Unsupported encryption version.');
  }

  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: unb64(encrypted.iv),
      tagLength: 128
    },
    key,
    unb64(encrypted.ciphertext)
  );

  const decoded = dec.decode(plaintext);

  return parseJSON
    ? JSON.parse(decoded)
    : decoded;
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
        name: 'ExpenseTracker'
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

  if (!credential) {
    throw new Error('Biometric registration failed.');
  }

  return b64(credential.rawId);
}

export async function bioAuth() {
  if (!state.auth?.bio) {
    throw new Error('No biometric credential is registered.');
  }

  const credential = await navigator.credentials.get({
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

  if (!credential) {
    throw new Error('Biometric authentication failed.');
  }
}
