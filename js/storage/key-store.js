
'use strict';

import {
  openDatabase,
  STORES,
  requestToPromise,
  transactionDone
} from './database.js';

const KEY_ID = 'local-dek';
const USER_ID_KEY = 'local-user-id';

/* ---------- local account identity ---------- */

async function getKeyStoreUserId() {
  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.METADATA,
    'readonly'
  );

  const completion = transactionDone(transaction);

  const record = await requestToPromise(
    transaction.objectStore(STORES.METADATA).get(USER_ID_KEY)
  );

  await completion;

  if (!record?.value) {
    throw new Error('Local account identity is missing.');
  }

  return record.value;
}

/* ---------- validate envelope ---------- */

function validateEnvelope(envelope) {
  if (
    !envelope
    || envelope.type !== 'pin-wrapped-dek'
    || envelope.version !== 1
    || envelope.algorithm !== 'PBKDF2-SHA256+AES-256-GCM'
    || envelope.iterations !== 600000
    || typeof envelope.encryptedKey !== 'string'
    || typeof envelope.salt !== 'string'
    || typeof envelope.iv !== 'string'
  ) {
    throw new Error('Invalid local key envelope.');
  }
}

/* ---------- create local key envelope ---------- */

export async function createLocalKeyEnvelope(envelope) {
  validateEnvelope(envelope);

  const userId = await getKeyStoreUserId();
  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.KEY_MATERIAL,
    'readwrite'
  );

  const completion = transactionDone(transaction);

  try {
    transaction.objectStore(STORES.KEY_MATERIAL).add({
      id: KEY_ID,
      userId,
      purpose: 'financial-data-encryption',
      envelope,
      updatedAt: new Date().toISOString()
    });

    await completion;
    return true;

  } catch (error) {
    await completion.catch(() => {});

    if (error?.name === 'ConstraintError') {
      throw new Error(
        'An encryption key already exists. Refusing to replace it.'
      );
    }

    throw error;
  }
}

/* ---------- replace local key envelope ---------- */

export async function replaceLocalKeyEnvelope(envelope) {
  validateEnvelope(envelope);

  const userId = await getKeyStoreUserId();
  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.KEY_MATERIAL,
    'readwrite'
  );

  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORES.KEY_MATERIAL);

  let validationError = null;

  const request = store.get(KEY_ID);

  request.onsuccess = () => {
    const existing = request.result;

    if (!existing) {
      validationError = new Error(
        'Cannot replace an encryption key that does not exist.'
      );

      transaction.abort();
      return;
    }

    if (
      existing.userId !== userId
      || existing.purpose !== 'financial-data-encryption'
    ) {
      validationError = new Error(
        'Refusing to replace an encryption key belonging to another account.'
      );

      transaction.abort();
      return;
    }

    store.put({
      id: KEY_ID,
      userId,
      purpose: 'financial-data-encryption',
      envelope,
      updatedAt: new Date().toISOString()
    });
  };

  try {
    await completion;
  } catch (error) {
    if (validationError) {
      throw validationError;
    }

    throw error;
  }

  return true;
}

/* ---------- retrieve local key envelope ---------- */

export async function getLocalKeyEnvelope() {
  const userId = await getKeyStoreUserId();
  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.KEY_MATERIAL,
    'readonly'
  );

  const completion = transactionDone(transaction);

  const record = await requestToPromise(
    transaction.objectStore(STORES.KEY_MATERIAL).get(KEY_ID)
  );

  await completion;

  if (!record) return null;

  if (record.userId !== userId) {
    throw new Error(
      'Stored encryption key belongs to a different local account.'
    );
  }

  if (
    record.purpose !== 'financial-data-encryption'
    || !record.envelope
  ) {
    throw new Error(
      'Stored encryption key metadata is invalid.'
    );
  }

  validateEnvelope(record.envelope);

  return record.envelope;
}

/* ---------- device biometric key envelope ---------- */

const BIO_KEY_ID = 'local-biometric-dek';

export async function createLocalBiometricEnvelope(envelope) {
  if (
    !envelope
    || envelope.type !== 'webauthn-prf-wrapped-dek'
    || envelope.version !== 1
  ) {
    throw new Error('Invalid biometric key envelope.');
  }

  const userId = await getKeyStoreUserId();
  const db = await openDatabase();
  const transaction = db.transaction(STORES.KEY_MATERIAL, 'readwrite');
  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORES.KEY_MATERIAL);

  store.add({
    id: BIO_KEY_ID,
    userId,
    purpose: 'biometric-data-encryption',
    envelope,
    updatedAt: new Date().toISOString()
  });

  try {
    await completion;
    return true;
  } catch (error) {
    await completion.catch(() => {});
    if (error?.name === 'ConstraintError') {
      throw new Error('Biometric unlock is already configured on this device.');
    }
    throw error;
  }
}

export async function getLocalBiometricEnvelope() {
  const userId = await getKeyStoreUserId();
  const db = await openDatabase();
  const transaction = db.transaction(STORES.KEY_MATERIAL, 'readonly');
  const completion = transactionDone(transaction);
  const record = await requestToPromise(
    transaction.objectStore(STORES.KEY_MATERIAL).get(BIO_KEY_ID)
  );
  await completion;

  if (!record) return null;
  if (record.userId !== userId || record.purpose !== 'biometric-data-encryption') {
    throw new Error('Stored biometric credential belongs to another account.');
  }
  return record.envelope || null;
}

export async function deleteLocalBiometricEnvelope() {
  const userId = await getKeyStoreUserId();
  const db = await openDatabase();
  const transaction = db.transaction(STORES.KEY_MATERIAL, 'readwrite');
  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORES.KEY_MATERIAL);
  const existing = await requestToPromise(store.get(BIO_KEY_ID));

  if (existing && (
    existing.userId !== userId
    || existing.purpose !== 'biometric-data-encryption'
  )) {
    transaction.abort();
    await completion.catch(() => {});
    throw new Error('Refusing to remove another account’s biometric credential.');
  }

  if (existing) store.delete(BIO_KEY_ID);
  await completion;
  return true;
}

/* ---------- remove local key envelope ---------- */

export async function deleteLocalKeyEnvelope() {
  const userId = await getKeyStoreUserId();
  const db = await openDatabase();

  const transaction = db.transaction(
    STORES.KEY_MATERIAL,
    'readwrite'
  );

  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORES.KEY_MATERIAL);

  const existing = await requestToPromise(
    store.get(KEY_ID)
  );

  if (existing && existing.userId !== userId) {
    transaction.abort();

    await completion.catch(() => {});

    throw new Error(
      'Refusing to delete another account’s encryption key.'
    );
  }

  if (existing) {
    store.delete(KEY_ID);
  }

  await completion;

  return true;
}
