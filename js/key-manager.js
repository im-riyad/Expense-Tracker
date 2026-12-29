
'use strict';

import {
  generateDataKeyMaterial,
  importDataKey,
  wrapDataKeyWithPin,
  unwrapDataKeyWithPin,
  wrapDataKeyForRecovery,
  bioRegister,
  bioAuth
} from './crypto.js';

import {
  createLocalKeyEnvelope,
  replaceLocalKeyEnvelope,
  getLocalKeyEnvelope,
  createLocalBiometricEnvelope,
  getLocalBiometricEnvelope,
  deleteLocalBiometricEnvelope
} from './storage/key-store.js';

let activeDataKey = null;

/* ---------- initialize encryption ---------- */

export async function initializeDataKey(pin) {
  activeDataKey = null;

  const existingEnvelope = await getLocalKeyEnvelope();

  if (existingEnvelope) {
    throw new Error(
      'An encryption key already exists. Unlock or recover the existing key instead.'
    );
  }

  const material = await generateDataKeyMaterial();

  try {
    const envelope = await wrapDataKeyWithPin(
      material.raw,
      pin
    );

    await createLocalKeyEnvelope(envelope);

    activeDataKey = material.key;

    return activeDataKey;

  } finally {
    material.raw.fill(0);
  }
}

/* ---------- unlock encryption ---------- */

export async function unlockDataKey(pin) {
  activeDataKey = null;

  const envelope = await getLocalKeyEnvelope();

  if (!envelope) {
    throw new Error(
      'No local encryption key exists. Account recovery is required.'
    );
  }

  const result = await unwrapDataKeyWithPin(
    envelope,
    pin
  );

  try {
    activeDataKey = result.key;

    return activeDataKey;

  } finally {
    result.raw.fill(0);
  }
}

/* ---------- restore key from verified cloud recovery ---------- */

export async function restoreDataKeyFromRecovery(
  encodedDataKey,
  pin
) {
  activeDataKey = null;

  if (await getLocalKeyEnvelope()) {
    throw new Error(
      'A local encryption key already exists. Recovery will not replace it.'
    );
  }

  if (typeof encodedDataKey !== 'string' || !encodedDataKey) {
    throw new Error('The recovered encryption key is missing.');
  }

  const binary = atob(encodedDataKey);
  const raw = Uint8Array.from(binary, char => char.charCodeAt(0));

  if (raw.length !== 32) {
    raw.fill(0);
    throw new Error('The recovered encryption key has an invalid length.');
  }

  try {
    const key = await importDataKey(raw);
    const envelope = await wrapDataKeyWithPin(raw, pin);
    await createLocalKeyEnvelope(envelope);
    activeDataKey = key;
    return key;
  } finally {
    raw.fill(0);
  }
}

/* ---------- active key access ---------- */

export function getActiveDataKey() {
  if (!activeDataKey) {
    throw new Error(
      'Financial encryption key is locked.'
    );
  }

  return activeDataKey;
}

export function clearActiveDataKey() {
  activeDataKey = null;
}

/* ---------- recover and re-protect an existing device key ---------- */

export async function replaceDataKeyPinFromRecovery(encodedDataKey, newPin) {
  activeDataKey = null;

  const previousEnvelope = await getLocalKeyEnvelope();
  if (!previousEnvelope) {
    throw new Error('This device has no existing encryption key. This recovery flow cannot initialize or replace a device account.');
  }

  if (typeof encodedDataKey !== 'string' || !encodedDataKey) {
    throw new Error('The cloud recovery key is missing.');
  }

  const binary = atob(encodedDataKey);
  const raw = Uint8Array.from(binary, char => char.charCodeAt(0));

  if (raw.length !== 32) {
    raw.fill(0);
    throw new Error('The cloud recovery key has an invalid length.');
  }

  try {
    const key = await importDataKey(raw);
    const newEnvelope = await wrapDataKeyWithPin(raw, newPin);

    // Replace only the existing local DEK envelope. Transaction records are untouched.
    await replaceLocalKeyEnvelope(newEnvelope);
    activeDataKey = key;

    return { previousEnvelope };
  } finally {
    raw.fill(0);
  }
}

/* ---------- change PIN protection ---------- */

export async function changeDataKeyPin(
  currentPin,
  newPin
) {
  const envelope = await getLocalKeyEnvelope();

  if (!envelope) {
    throw new Error(
      'Local encryption key is unavailable.'
    );
  }

  const result = await unwrapDataKeyWithPin(
    envelope,
    currentPin
  );

  try {
    const newEnvelope = await wrapDataKeyWithPin(
      result.raw,
      newPin
    );

    await replaceLocalKeyEnvelope(newEnvelope);

    activeDataKey = result.key;

    return true;

  } finally {
    result.raw.fill(0);
  }
}

/* ---------- biometric unlock ---------- */

export async function enableBiometricUnlock(pin, email) {
  const localEnvelope = await getLocalKeyEnvelope();
  if (!localEnvelope) throw new Error('The local encryption key is unavailable.');

  const result = await unwrapDataKeyWithPin(localEnvelope, pin);
  try {
    const biometricEnvelope = await bioRegister(email, result.raw);
    await deleteLocalBiometricEnvelope();
    await createLocalBiometricEnvelope(biometricEnvelope);
    return true;
  } finally {
    result.raw.fill(0);
  }
}

export async function unlockDataKeyWithBiometric() {
  const envelope = await getLocalBiometricEnvelope();
  if (!envelope) throw new Error('Biometric unlock is not configured on this device.');

  const raw = await bioAuth(envelope);
  try {
    activeDataKey = await importDataKey(raw);
    return activeDataKey;
  } finally {
    raw.fill(0);
  }
}

export async function disableBiometricUnlock() {
  await deleteLocalBiometricEnvelope();
  return true;
}

/* ---------- setup status ---------- */

export async function hasLocalDataKey() {
  return Boolean(
    await getLocalKeyEnvelope()
  );
}

/* ---------- cloud recovery envelope ---------- */

export async function createRecoveryEnvelope(
  pin,
  publicKeySpkiBase64,
  keyId
) {
  const envelope = await getLocalKeyEnvelope();

  if (!envelope) {
    throw new Error('The local encryption key is unavailable.');
  }

  const result = await unwrapDataKeyWithPin(envelope, pin);

  try {
    return await wrapDataKeyForRecovery(
      result.raw,
      publicKeySpkiBase64,
      keyId
    );
  } finally {
    result.raw.fill(0);
  }
}
