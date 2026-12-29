'use strict';

import { getSupabaseClient } from '../supabase.js';
import { decryptData } from '../crypto.js';
import { getActiveDataKey } from '../key-manager.js';
import { state } from '../core.js';
import { getLocalUserId, initializeTransactionStore } from './transaction-store.js';
import { getAllByIndex } from './repositories.js';
import { STORES, openDatabase, transactionDone } from './database.js';

const STORE = STORES.TRANSACTIONS;

function transactionAAD(cloudUserId, recordId) {
  return `ExpenseTracker:transaction:v1:${cloudUserId}:${recordId}`;
}

function toMillis(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function compareRecords(a, b) {
  const revisionA = Number(a.revision) || 1;
  const revisionB = Number(b.revision) || 1;
  if (revisionA !== revisionB) return revisionA - revisionB;

  const updatedA = toMillis(a.updatedAt);
  const updatedB = toMillis(b.updatedAt);
  if (updatedA !== updatedB) return updatedA - updatedB;

  return 0;
}

function validatePayload(payload, nonce) {
  if (
    !payload ||
    payload.algorithm !== 'AES-256-GCM' ||
    ![1, 2].includes(payload.version) ||
    typeof payload.iv !== 'string' ||
    typeof payload.ciphertext !== 'string' ||
    payload.iv !== nonce
  ) {
    throw new Error('Cloud transaction has an unsupported encrypted format. Sync stopped safely.');
  }
}

async function decodeCloudRecord(row, localUserId, cloudUserId, key) {
  if (
    row.user_id !== cloudUserId ||
    typeof row.record_id !== 'string' ||
    !row.record_id ||
    row.format_version !== 1 ||
    !Number.isInteger(Number(row.revision)) ||
    Number(row.revision) < 1 ||
    typeof row.ciphertext !== 'string' ||
    typeof row.nonce !== 'string'
  ) {
    throw new Error('Cloud returned invalid transaction metadata. No local records were changed.');
  }

  let payload;
  try {
    payload = JSON.parse(row.ciphertext);
  } catch {
    throw new Error('A cloud transaction has invalid encrypted data. Sync stopped safely.');
  }

  validatePayload(payload, row.nonce);

  const financialData = await decryptData(
    payload,
    key,
    true,
    transactionAAD(cloudUserId, row.record_id)
  );

  if (
    !financialData ||
    typeof financialData !== 'object' ||
    Array.isArray(financialData)
  ) {
    throw new Error('A cloud transaction could not be decrypted safely.');
  }

  const createdAt = toMillis(row.created_at);
  const updatedAt = toMillis(row.updated_at, createdAt);
  const deletedAt = row.deleted_at == null ? null : toMillis(row.deleted_at);

  return {
    id: row.record_id,
    userId: localUserId,
    cryptoUserId: cloudUserId,
    ts: createdAt || updatedAt,
    createdAt: createdAt || updatedAt,
    updatedAt: updatedAt || createdAt,
    deletedAt,
    revision: Number(row.revision),
    encrypted: true,
    encryptionVersion: 1,
    payload
  };
}

async function commitRemoteWinners(localUserId, originalRecords, winners) {
  if (!winners.length) return;

  const db = await openDatabase();
  const transaction = db.transaction(STORE, 'readwrite');
  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORE);
  const request = store.index('userId').getAll(localUserId);

  request.onsuccess = () => {
    try {
      const current = request.result;
      if (current.length !== originalRecords.length) {
        throw new Error('Local transactions changed during cloud sync. No downloaded records were committed; synchronization will retry.');
      }

      const originalById = new Map(originalRecords.map(record => [record.id, record]));
      for (const record of current) {
        const original = originalById.get(record.id);
        if (!original || JSON.stringify(record) !== JSON.stringify(original)) {
          throw new Error('A local transaction changed during cloud sync. No downloaded records were committed; synchronization will retry.');
        }
      }

      for (const winner of winners) store.put(winner);
    } catch (error) {
      try { transaction.abort(); } catch {}
      console.warn('Cloud sync local commit rejected:', error);
    }
  };

  request.onerror = () => {
    try { transaction.abort(); } catch {}
  };

  await completion;
}

function encodeLocalRecord(record, cloudUserId) {
  if (
    !record ||
    record.cryptoUserId !== cloudUserId ||
    record.encrypted !== true ||
    record.encryptionVersion !== 1 ||
    !record.payload ||
    typeof record.id !== 'string'
  ) {
    throw new Error('A local transaction is not ready for secure cloud sync. No cloud records were changed.');
  }

  validatePayload(record.payload, record.payload.iv);

  return {
    user_id: cloudUserId,
    record_id: record.id,
    ciphertext: JSON.stringify(record.payload),
    nonce: record.payload.iv,
    format_version: 1,
    revision: Number(record.revision) || 1,
    created_at: new Date(toMillis(record.createdAt, record.ts)).toISOString(),
    updated_at: new Date(toMillis(record.updatedAt, record.ts)).toISOString(),
    deleted_at: record.deletedAt == null
      ? null
      : new Date(toMillis(record.deletedAt)).toISOString()
  };
}

let activeSyncPromise = null;
let activeSyncUserId = null;

/*
 * Pull and authenticate the complete encrypted account history, reconcile
 * by revision then update timestamp, commit remote winners locally, and
 * upload the resulting encrypted snapshot. No financial fields leave the
 * browser in plaintext.
 */
async function performSync(cloudUserId) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account is required for synchronization.');
  }

  const client = getSupabaseClient();
  const sessionResult = await client.auth.getUser();
  if (sessionResult.error) throw new Error(sessionResult.error.message);

  if (sessionResult.data.user?.id !== cloudUserId) {
    throw new Error('The active cloud account changed. Synchronization was stopped.');
  }

  const localUserId = await getLocalUserId();
  const key = getActiveDataKey();

  const remoteRows = [];
  const pageSize = 500;

  for (let offset = 0; ; offset += pageSize) {
    const remoteResult = await client
      .from('encrypted_records')
      .select('user_id,record_id,ciphertext,nonce,format_version,revision,created_at,updated_at,deleted_at')
      .eq('user_id', cloudUserId)
      .order('record_id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (remoteResult.error) {
      throw new Error(remoteResult.error.message);
    }

    remoteRows.push(...(remoteResult.data || []));
    if (!remoteResult.data || remoteResult.data.length < pageSize) break;
  }

  const localRecords = await getAllByIndex(STORE, 'userId', localUserId);
  const localById = new Map(localRecords.map(record => [record.id, record]));
  const mergedById = new Map(localById);

  for (const row of remoteRows) {
    const remoteRecord = await decodeCloudRecord(
      row,
      localUserId,
      cloudUserId,
      key
    );
    const localRecord = mergedById.get(remoteRecord.id);

    if (!localRecord || compareRecords(remoteRecord, localRecord) > 0) {
      mergedById.set(remoteRecord.id, remoteRecord);
    } else if (localRecord.cryptoUserId !== cloudUserId) {
      throw new Error('A local transaction belongs to another cloud identity. Sync stopped safely.');
    } else if (
      compareRecords(remoteRecord, localRecord) === 0 &&
      JSON.stringify(remoteRecord.payload) !== JSON.stringify(localRecord.payload)
    ) {
      throw new Error('A transaction has conflicting edits with the same revision. No records were overwritten; please keep both devices online and retry.');
    }
  }

  const mergedRecords = Array.from(mergedById.values());

  // Validate every local winner with authenticated decryption before any write.
  for (const record of mergedRecords) {
    if (
      record.userId !== localUserId ||
      record.cryptoUserId !== cloudUserId ||
      record.encrypted !== true ||
      record.encryptionVersion !== 1
    ) {
      throw new Error('A local transaction failed sync validation. No records were changed.');
    }

    await decryptData(
      record.payload,
      key,
      true,
      transactionAAD(cloudUserId, record.id)
    );
  }

  const remoteWinners = mergedRecords.filter(record => {
    const original = localById.get(record.id);
    return !original || compareRecords(record, original) > 0;
  });

  if (remoteWinners.length) {
    await commitRemoteWinners(localUserId, localRecords, remoteWinners);
  }

  const rowsToUpload = mergedRecords.map(record =>
    encodeLocalRecord(record, cloudUserId)
  );

  const uploadBatchSize = 100;

  for (let offset = 0; offset < rowsToUpload.length; offset += uploadBatchSize) {
    const batch = rowsToUpload.slice(offset, offset + uploadBatchSize);

    const uploadResult = await client.rpc(
      'sync_encrypted_records',
      { p_records: batch }
    );

    if (uploadResult.error) {
      throw new Error(uploadResult.error.message);
    }
  }

  return {
    downloaded: remoteWinners.length,
    uploaded: rowsToUpload.length,
    total: mergedRecords.length
  };
}

export function syncTransactions(cloudUserId) {
  if (activeSyncPromise) {
    if (activeSyncUserId !== cloudUserId) {
      return Promise.reject(new Error('Another cloud account synchronization is already running.'));
    }

    // Queue another pass so local edits made during an active
    // sync are included rather than silently waiting for next login.
    let queued;
    queued = activeSyncPromise
      .then(() => performSync(cloudUserId))
      .finally(() => {
        if (activeSyncPromise === queued) {
          activeSyncPromise = null;
          activeSyncUserId = null;
        }
      });

    activeSyncPromise = queued;
    return queued;
  }

  activeSyncUserId = cloudUserId;
  let initial;
  initial = performSync(cloudUserId).finally(() => {
    if (activeSyncPromise === initial) {
      activeSyncPromise = null;
      activeSyncUserId = null;
    }
  });

  activeSyncPromise = initial;
  return initial;
}

/* Retry deferred offline changes when connectivity returns. */
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    const cloudUserId = state.auth?.cloudUserId;
    if (!state.unlocked || !cloudUserId) return;

    void syncTransactions(cloudUserId)
      .then(async () => {
        if (!state.unlocked || state.auth?.cloudUserId !== cloudUserId) return;
        const refreshed = await initializeTransactionStore(cloudUserId);
        state.items = refreshed.transactions;
        document.dispatchEvent(new CustomEvent('expense-data-changed'));
      })
      .catch(error => {
        console.warn('ExpenseTracker reconnect sync deferred:', error);
      });
  });
}
