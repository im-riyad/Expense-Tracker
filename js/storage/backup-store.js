'use strict';

import {
  STORES,
  openDatabase,
  transactionDone
} from './database.js';

import {
  getLocalUserId
} from './transaction-store.js';

import {
  getAllByIndex
} from './repositories.js';

import {
  encryptData,
  decryptData
} from '../crypto.js';

import {
  getActiveDataKey
} from '../key-manager.js';

const STORE = STORES.TRANSACTIONS;

function transactionAAD(userId, transactionId) {
  return `ExpenseTracker:transaction:v1:${userId}:${transactionId}`;
}

function transactionKey(item) {
  return JSON.stringify([
    item.date,
    item.type,
    Number(item.amount),
    item.cat,
    item.method,
    item.note,
    item.direction || '',
    item.person || ''
  ]);
}

function metadataFrom(record) {
  return {
    id: record.id,
    userId: record.userId,
    cryptoUserId: record.cryptoUserId ?? null,
    ts: record.ts,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt ?? null,
    revision: record.revision ?? 1
  };
}

async function decryptRecord(record, userId, cloudUserId, key) {
  if (
    !record
    || record.userId !== userId
    || record.cryptoUserId !== cloudUserId
    || typeof record.id !== 'string'
    || !record.id
    || record.encrypted !== true
    || record.encryptionVersion !== 1
    || !record.payload
  ) {
    throw new Error(
      'A stored transaction has invalid encryption metadata. Backup was stopped.'
    );
  }

  const financialData = await decryptData(
    record.payload,
    key,
    true,
    transactionAAD(record.cryptoUserId, record.id)
  );

  if (
    !financialData
    || typeof financialData !== 'object'
    || Array.isArray(financialData)
  ) {
    throw new Error('A transaction could not be decrypted safely.');
  }

  return {
    ...metadataFrom(record),
    ...financialData
  };
}

function splitFinancialData(item) {
  const {
    id,
    userId,
    cryptoUserId,
    ts,
    createdAt,
    updatedAt,
    deletedAt,
    revision,
    encrypted,
    encryptionVersion,
    payload,
    ...financialData
  } = item;

  return financialData;
}

async function encryptRecord(item, userId, cloudUserId, key) {
  const payload = await encryptData(
    splitFinancialData(item),
    key,
    transactionAAD(cloudUserId, item.id)
  );

  return {
    id: item.id,
    userId,
    cryptoUserId: cloudUserId,
    ts: item.ts,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    deletedAt: item.deletedAt ?? null,
    revision: item.revision ?? 1,
    encrypted: true,
    encryptionVersion: 1,
    payload
  };
}

/*
 * Read every record, including tombstones, and decrypt it using
 * the same AAD and active key as the transaction store.
 */
export async function readTransactionsForBackup(cloudUserId) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required for backup.');
  }

  const userId = await getLocalUserId();
  const key = getActiveDataKey();

  const stored = await getAllByIndex(
    STORE,
    'userId',
    userId
  );

  const transactions = [];

  for (const record of stored) {
    transactions.push(
      await decryptRecord(record, userId, cloudUserId, key)
    );
  }

  transactions.sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || ''))
    || (a.ts || 0) - (b.ts || 0)
  );

  return { userId, transactions };
}

/*
 * Import is prepared outside the IndexedDB transaction because WebCrypto
 * is asynchronous. The final write rechecks the database snapshot and
 * commits only encrypted records in one readwrite transaction.
 */
export async function importTransactionsAtomically(imported, mode, cloudUserId) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required for backup import.');
  }
  if (!Array.isArray(imported)) {
    throw new TypeError('Imported transactions must be an array.');
  }

  if (!['merge', 'replace'].includes(mode)) {
    throw new Error('Invalid import mode.');
  }

  const userId = await getLocalUserId();
  const key = getActiveDataKey();

  const originalStored = await getAllByIndex(
    STORE,
    'userId',
    userId
  );

  const originalById = new Map(
    originalStored.map(record => [record.id, record])
  );

  const originalPlain = [];

  for (const record of originalStored) {
    originalPlain.push(
      await decryptRecord(record, userId, cloudUserId, key)
    );
  }

  const encryptedImported = [];

  for (const item of imported) {
    encryptedImported.push(
      await encryptRecord(item, userId, cloudUserId, key)
    );
  }

  const db = await openDatabase();
  const transaction = db.transaction(STORE, 'readwrite');
  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORE);
  const request = store.index('userId').getAll(userId);

  let operationError = null;

  request.onsuccess = () => {
    try {
      const currentStored = request.result;

      if (currentStored.length !== originalStored.length) {
        throw new Error(
          'Local transactions changed during import. Nothing was imported; please retry.'
        );
      }

      for (const current of currentStored) {
        const original = originalById.get(current.id);

        if (
          !original
          || JSON.stringify(current) !== JSON.stringify(original)
        ) {
          throw new Error(
            'Local transactions changed during import. Nothing was imported; please retry.'
          );
        }
      }

      if (mode === 'replace') {
        const now = Date.now();

        for (const record of currentStored) {
          if (record.deletedAt == null) {
            store.put({
              ...record,
              deletedAt: now,
              updatedAt: now,
              revision: (record.revision || 1) + 1
            });
          }
        }

        for (const record of encryptedImported) {
          store.put(record);
        }

        return;
      }

      const existingIds = new Set(
        currentStored.map(record => record.id)
      );

      const existingKeys = new Set(
        originalPlain
          .filter(item => item.deletedAt == null)
          .map(transactionKey)
      );

      for (let index = 0; index < imported.length; index++) {
        const item = imported[index];
        const id = item.id;
        const keyValue = transactionKey(item);

        if (
          existingIds.has(id)
          || existingKeys.has(keyValue)
        ) {
          continue;
        }

        store.add(encryptedImported[index]);
        existingIds.add(id);

        if (item.deletedAt == null) {
          existingKeys.add(keyValue);
        }
      }

    } catch (error) {
      operationError = error;

      try {
        transaction.abort();
      } catch {
        // The transaction may already have aborted.
      }
    }
  };

  request.onerror = () => {
    operationError = request.error || new Error('Could not read local transactions.');

    try {
      transaction.abort();
    } catch {
      // The transaction may already have aborted.
    }
  };

  try {
    await completion;
  } catch (error) {
    throw operationError || error;
  }

  return true;
}
