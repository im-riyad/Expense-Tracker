
'use strict';

import {
  generateDataKeyMaterial,
  wrapDataKeyWithPin,
  unwrapDataKeyWithPin,
  wrapDataKeyForRecovery
} from './crypto.js';

import {
  createLocalKeyEnvelope,
  replaceLocalKeyEnvelope,
  getLocalKeyEnvelope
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
