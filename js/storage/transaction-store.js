
'use strict';

import {
  STORES,
  openDatabase,
  transactionDone
} from './database.js';

import {
  get,
  getAllByIndex,
  add,
  put
} from './repositories.js';

import {
  encryptData,
  decryptData
} from '../crypto.js';

import {
  getActiveDataKey
} from '../key-manager.js';

const USER_ID_KEY = 'local-user-id';
const MIGRATION_KEY = 'migration:localStorage-to-indexeddb:v1';

const STORE = STORES.TRANSACTIONS;

async function restoreMonthBeforeMutation(cloudUserId, date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('A valid transaction date is required before checking archived months.');
  }
  const month = date.slice(0, 7);
  if (!navigator.onLine) {
    const cachedArchive = await get(
      STORES.METADATA,
      `archive-month:${cloudUserId}:${month}`
    );
    if (cachedArchive?.status === 'committed') {
      throw new Error('This month is archived in the cloud. Reconnect to restore it before making changes.');
    }
    // Preserve normal offline transaction entry for months not known to be
    // archived. If another device archived this month while offline, sync
    // will detect its retirement reference and preserve the local edit.
    return;
  }
  const { restoreArchivedMonth } = await import('./cloud-archive.js');
  await restoreArchivedMonth(cloudUserId, month);
}

/* ---------- account identity ---------- */

export async function getLocalUserId() {
  const user = await get(
    STORES.METADATA,
    USER_ID_KEY
  );

  if (
    !user?.value ||
    typeof user.value !== 'string'
  ) {
    throw new Error(
      'Local account identity is missing. Complete migration first.'
    );
  }

  return user.value;
}

/* ---------- encryption helpers ---------- */

function transactionAAD(userId, transactionId) {
  return `ExpenseTracker:transaction:v1:${userId}:${transactionId}`;
}

function splitTransaction(record) {
  const {
    id,
    userId,
    cryptoUserId,
    ts,
    createdAt,
    updatedAt,
    serverUpdatedAt,
    deletedAt,
    revision,
    serverRevision,
    syncPending,
    syncConflict,
    encrypted,
    encryptionVersion,
    payload,
    ...financialData
  } = record;

  return {
    metadata: {
      id,
      userId,
      cryptoUserId: cryptoUserId ?? null,
      ts,
      createdAt,
      updatedAt,
      deletedAt: deletedAt ?? null,
      revision: revision ?? 1,
      serverRevision: Number.isInteger(Number(serverRevision)) ? Number(serverRevision) : null,
      serverUpdatedAt: Number(serverUpdatedAt) || 0,
      syncPending: syncPending === true,
      syncConflict: syncConflict ?? null
    },
    financialData
  };
}

async function encryptTransaction(record, key) {
  if (!record?.id || !record?.userId) {
    throw new Error(
      'Cannot encrypt a transaction without an ID and user ID.'
    );
  }

  const {
    metadata,
    financialData
  } = splitTransaction(record);

  const payload = await encryptData(
    financialData,
    key,
    transactionAAD(
      metadata.cryptoUserId || metadata.userId,
      metadata.id
    )
  );

  return {
    ...metadata,
    encrypted: true,
    encryptionVersion: 1,
    payload
  };
}

async function decryptTransaction(record, key) {
  if (
    !record?.id ||
    !record?.userId ||
    record.encrypted !== true ||
    record.encryptionVersion !== 1 ||
    !record.payload
  ) {
    throw new Error(
      'Transaction encryption metadata is invalid.'
    );
  }

  const financialData = await decryptData(
    record.payload,
    key,
    true,
    transactionAAD(
      record.cryptoUserId || record.userId,
      record.id
    )
  );

  return {
    id: record.id,
    userId: record.userId,
    cryptoUserId: record.cryptoUserId ?? null,
    ts: record.ts,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt ?? null,
    revision: record.revision ?? 1,
    serverRevision: Number.isInteger(Number(record.serverRevision)) ? Number(record.serverRevision) : null,
    serverUpdatedAt: Number(record.serverUpdatedAt) || 0,
    syncPending: record.syncPending === true,
    syncConflict: record.syncConflict ?? null,
    ...financialData
  };
}

/* ---------- validation ---------- */

function validateTransaction(data) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data)
  ) {
    throw new TypeError(
      'A transaction object is required.'
    );
  }

  const amount = Number(data.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(
      'Transaction amount must be positive.'
    );
  }

  if (!['income', 'expense', 'debt'].includes(data.type)) {
    throw new Error(
      'Invalid transaction type.'
    );
  }

  if (
    typeof data.date !== 'string' ||
    !data.date
  ) {
    throw new Error(
      'A valid transaction date is required.'
    );
  }

  if (!data.cat || !data.method) {
    throw new Error(
      'Transaction category and payment method are required.'
    );
  }

  if (data.type === 'debt') {
    if (!['i-owe', 'owed-to-me'].includes(data.direction)) throw new Error('Invalid debt direction.');
    if (typeof data.person !== 'string' || !data.person.trim() || data.person.length > 80) throw new Error('A valid person name is required for a debt.');
    const repayments = Array.isArray(data.repayments) ? data.repayments : [];
    let repaidTotal = 0;
    for (const payment of repayments) {
      const paid = Number(payment?.amount);
      if (!Number.isFinite(paid) || paid <= 0 || typeof payment.date !== 'string' || !payment.date || typeof payment.method !== 'string' || !payment.method) throw new Error('A debt repayment record is invalid.');
      repaidTotal += paid;
    }
    if (repaidTotal > amount + 0.000001) throw new Error('Total repayments cannot exceed the original debt amount.');
    return { ...data, amount, person: data.person.trim(), repayments };
  }

  return { ...data, amount };
}

/* ---------- migration snapshot protection ---------- */

function sameRecord(a, b) {
  /*
   * Both values originate from IndexedDB structured
   * clones. This comparison detects changes between
   * reading records and committing encrypted records.
   */

  return JSON.stringify(a) === JSON.stringify(b);
}

async function commitEncryptedRecords(
  userId,
  originalRecords,
  preparedRecords
) {
  const db = await openDatabase();

  const transaction = db.transaction(
    STORE,
    'readwrite'
  );

  const completion = transactionDone(transaction);

  try {
    const store = transaction.objectStore(STORE);

    const request = store
      .index('userId')
      .getAll(userId);

    request.onsuccess = () => {
      try {
        const currentRecords = request.result;

        if (
          currentRecords.length !== originalRecords.length
        ) {
          throw new Error(
            'Transactions changed during encryption migration. Please retry.'
          );
        }

        const originalById = new Map(
          originalRecords.map(record => [
            record.id,
            record
          ])
        );

        for (const current of currentRecords) {
          const original = originalById.get(current.id);

          if (
            !original ||
            !sameRecord(current, original)
          ) {
            throw new Error(
              'A transaction changed during encryption migration. No migration records were committed.'
            );
          }
        }

        for (const record of preparedRecords) {
          store.put(record);
        }

      } catch (error) {
        try {
          transaction.abort();
        } catch {
          // The transaction may already have aborted.
        }

        console.error(
          'Encryption migration commit failed:',
          error
        );
      }
    };

    request.onerror = () => {
      try {
        transaction.abort();
      } catch {
        // The transaction may already have aborted.
      }
    };

    await completion;

  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // The transaction may already have completed.
    }

    await completion.catch(() => {});

    throw error;
  }
}

/* ---------- atomic encryption migration ---------- */

async function migrateTransactionIdentity(userId, cloudUserId, records, key) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required before opening financial records.');
  }

  const preparedRecords = [];

  for (const record of records) {
    if (record.userId !== userId) {
      throw new Error('A transaction belongs to a different local account.');
    }

    if (record.encrypted === true) {
      const decrypted = await decryptTransaction(record, key);

      if (record.cryptoUserId && record.cryptoUserId !== cloudUserId) {
        throw new Error('A transaction is bound to a different cloud account. No local records were changed.');
      }

      if (record.cryptoUserId === cloudUserId) continue;

      preparedRecords.push(await encryptTransaction({
        ...decrypted,
        cryptoUserId: cloudUserId
      }, key));
      continue;
    }

    if (record.encrypted !== undefined && record.encrypted !== false) {
      throw new Error('A transaction has an unknown encryption state.');
    }

    preparedRecords.push(await encryptTransaction({
      ...record,
      cryptoUserId: cloudUserId
    }, key));
  }

  if (preparedRecords.length === 0) return 0;

  await commitEncryptedRecords(userId, records, preparedRecords);
  return preparedRecords.length;
}

/* ---------- initialization ---------- */

/*
 * Must only be called after the account's encryption
 * key has been successfully unlocked.
 */

export async function initializeTransactionStore(cloudUserId) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required.');
  }

  const userId = await getLocalUserId();
  const key = getActiveDataKey();

  const migration = await get(
    STORES.METADATA,
    MIGRATION_KEY
  );

  if (
    !migration ||
    migration.userId !== userId
  ) {
    throw new Error(
      'Transaction migration is incomplete or belongs to another local account.'
    );
  }

  // A newly recovered device downloads committed archives into local
  // encrypted storage. This never rehydrates retired payloads in PostgreSQL.
  const { restoreCommittedArchivesLocally } = await import('./cloud-archive.js');
  await restoreCommittedArchivesLocally(cloudUserId, userId);

  const records = await getAllByIndex(
    STORE,
    'userId',
    userId
  );

  const migratedCount = await migrateTransactionIdentity(
    userId,
    cloudUserId,
    records,
    key
  );

  const encryptedRecords = await getAllByIndex(
    STORE,
    'userId',
    userId
  );

  const transactions = [];

  for (const record of encryptedRecords) {
    if (record.encrypted !== true) {
      throw new Error(
        'A transaction was not encrypted successfully.'
      );
    }

    // Deleted records remain encrypted in storage. A deleted record with
    // an unresolved sync conflict must remain visible so the user can decide
    // whether the local deletion or cloud version should win.
    if (record.deletedAt != null && !record.syncConflict) continue;

    transactions.push(
      await decryptTransaction(record, key)
    );
  }

  transactions.sort((a, b) => {
    return b.date.localeCompare(a.date)
      || b.ts - a.ts;
  });

  // Completed months are archived only after the account's local data
  // has been unlocked, recovered and synchronized. This is also reached
  // after successful transaction mutations and reconnect synchronization.
  if (typeof navigator === 'undefined' || navigator.onLine) {
    const { archiveCompletedMonthsAutomatically } = await import('./cloud-archive.js');
    await archiveCompletedMonthsAutomatically(cloudUserId).catch(error => {
      console.warn('Automatic cloud archival was deferred safely:', error);
    });
  }

  return {
    userId,
    transactions,
    totalRecords: encryptedRecords.length,
    migratedCount
  };
}

/* ---------- create ---------- */

export async function createTransaction(userId, cloudUserId, data) {
  const currentUserId = await getLocalUserId();

  if (!userId || userId !== currentUserId) {
    throw new Error(
      'Invalid local account identity.'
    );
  }

  const key = getActiveDataKey();
  const valid = validateTransaction(data);
  await restoreMonthBeforeMutation(cloudUserId, valid.date);
  const now = Date.now();

  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required.');
  }

  const record = {
    ...valid,
    recordedAt: now,
    id: crypto.randomUUID(),
    userId: currentUserId,
    cryptoUserId: cloudUserId,
    ts: now,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    revision: 1,
    serverRevision: 0,
    syncPending: true
  };

  const encryptedRecord = await encryptTransaction(
    record,
    key
  );

  await add(
    STORE,
    encryptedRecord
  );

  return record;
}

/* ---------- update ---------- */

export async function updateTransaction(
  userId,
  cloudUserId,
  transactionId,
  data
) {
  const currentUserId = await getLocalUserId();

  if (!userId || userId !== currentUserId) {
    throw new Error(
      'Invalid local account identity.'
    );
  }

  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required.');
  }

  const key = getActiveDataKey();

  let existing = await get(STORE, transactionId);

  if (!existing || existing.userId !== currentUserId) {
    throw new Error('Transaction not found.');
  }
  if (existing.cryptoUserId !== cloudUserId) {
    throw new Error('Transaction encryption identity does not match the signed-in cloud account.');
  }
  if (existing.syncConflict) {
    throw new Error('Resolve this transaction sync conflict before editing it.');
  }
  if (existing.deletedAt != null) {
    throw new Error('Deleted transactions cannot be edited.');
  }

  let decrypted = existing.encrypted === true
    ? await decryptTransaction(existing, key)
    : existing;
  const valid = validateTransaction(data);

  // Restore both the source month and destination month before changing a
  // transaction's date. Re-read IndexedDB after restoration/synchronization
  // so the edit uses the latest acknowledged server baseline.
  await restoreMonthBeforeMutation(cloudUserId, decrypted.date);
  if (valid.date.slice(0, 7) !== decrypted.date.slice(0, 7)) {
    await restoreMonthBeforeMutation(cloudUserId, valid.date);
  }
  existing = await get(STORE, transactionId);
  if (!existing || existing.userId !== currentUserId || existing.syncConflict) {
    throw new Error('The transaction changed during archive restoration. Review synchronization before retrying.');
  }
  decrypted = existing.encrypted === true
    ? await decryptTransaction(existing, key)
    : existing;
  const now = Date.now();

  const updated = {
    ...decrypted,
    ...valid,
    // Preserve the original, encrypted creation timestamp on every edit.
    recordedAt: Number(decrypted.recordedAt || decrypted.createdAt || decrypted.ts) || now,
    id: decrypted.id,
    userId: currentUserId,
    cryptoUserId: cloudUserId,
    createdAt: decrypted.createdAt,
    updatedAt: now,
    revision: (decrypted.revision || 0) + 1,
    serverRevision: Number.isInteger(Number(existing.serverRevision)) ? Number(existing.serverRevision) : null,
    syncPending: true
  };

  const encryptedRecord = await encryptTransaction(
    updated,
    key
  );

  await put(
    STORE,
    encryptedRecord
  );

  return updated;
}

/* ---------- soft deletion ---------- */

export async function softDeleteTransaction(
  userId,
  cloudUserId,
  transactionId
) {
  const currentUserId = await getLocalUserId();

  if (!userId || userId !== currentUserId) {
    throw new Error(
      'Invalid local account identity.'
    );
  }

  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account identity is required.');
  }

  const key = getActiveDataKey();

  let existing = await get(STORE, transactionId);
  if (!existing || existing.userId !== currentUserId) {
    throw new Error('Transaction not found.');
  }
  if (existing.cryptoUserId !== cloudUserId) {
    throw new Error('Transaction encryption identity does not match the signed-in cloud account.');
  }
  if (existing.syncConflict) {
    throw new Error('Resolve this transaction sync conflict before deleting it.');
  }

  let decrypted = existing.encrypted === true
    ? await decryptTransaction(existing, key)
    : existing;
  await restoreMonthBeforeMutation(cloudUserId, decrypted.date);
  existing = await get(STORE, transactionId);
  if (!existing || existing.userId !== currentUserId || existing.syncConflict) {
    throw new Error('The transaction changed during archive restoration. Review synchronization before retrying.');
  }
  decrypted = existing.encrypted === true
    ? await decryptTransaction(existing, key)
    : existing;

  if (decrypted.deletedAt != null) {
    return decrypted;
  }

  const now = Date.now();

  const deleted = {
    ...decrypted,
    deletedAt: now,
    updatedAt: now,
    revision: (decrypted.revision || 0) + 1,
    serverRevision: Number.isInteger(Number(existing.serverRevision)) ? Number(existing.serverRevision) : null,
    syncPending: true
  };

  // Re-encrypt even if the original record was plaintext.
  const encryptedRecord = await encryptTransaction(
    deleted,
    key
  );

  await put(
    STORE,
    encryptedRecord
  );

  return deleted;
}

/* ---------- explicit sync conflict resolution ---------- */

export async function resolveTransactionConflict(transactionId, resolution) {
  if (!['keep-local', 'use-cloud'].includes(resolution)) {
    throw new Error('Choose which transaction version to keep.');
  }

  const userId = await getLocalUserId();
  const key = getActiveDataKey();
  const existing = await get(STORE, transactionId);

  if (!existing || existing.userId !== userId || !existing.syncConflict) {
    throw new Error('This transaction has no pending sync conflict.');
  }

  const conflict = existing.syncConflict;

  if (
    !Number.isInteger(Number(conflict.cloudServerRevision)) ||
    Number(conflict.cloudServerRevision) < 1 ||
    !conflict.cloudPayload
  ) {
    throw new Error('The saved cloud conflict version is incomplete. No data was changed.');
  }

  let resolved;

  if (resolution === 'keep-local') {
    const decrypted = await decryptTransaction(existing, key);

    resolved = await encryptTransaction({
      ...decrypted,
      serverRevision: Number(conflict.cloudServerRevision),
      serverUpdatedAt: Number(conflict.cloudServerUpdatedAt) || 0,
      syncPending: true,
      syncConflict: null
    }, key);
  } else {
    validateTransaction(
      await decryptData(
        conflict.cloudPayload,
        key,
        true,
        transactionAAD(existing.cryptoUserId || existing.userId, existing.id)
      )
    );

    resolved = {
      ...existing,
      revision: Number(conflict.cloudRevision),
      updatedAt: Number(conflict.cloudUpdatedAt) || existing.updatedAt,
      deletedAt: conflict.cloudDeletedAt ?? null,
      serverRevision: Number(conflict.cloudServerRevision),
      serverUpdatedAt: Number(conflict.cloudServerUpdatedAt) || 0,
      syncPending: false,
      syncConflict: null,
      payload: conflict.cloudPayload
    };
  }

  await put(STORE, resolved);
  return true;
}
