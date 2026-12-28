
'use strict';

import {
  openDatabase,
  transactionDone
} from './database.js';

const LEGACY_DATA_KEY = 'xt_data';
const USER_ID_KEY = 'local-user-id';
const MIGRATION_KEY = 'migration:localStorage-to-indexeddb:v1';

const TRANSACTIONS_STORE = 'transactions';
const METADATA_STORE = 'metadata';

/* ---------- identifiers ---------- */

function createId() {
  return crypto.randomUUID();
}

/* ---------- legacy data ---------- */

function readLegacyTransactions() {
  const raw = localStorage.getItem(LEGACY_DATA_KEY);

  if (raw === null) return [];

  const records = JSON.parse(raw);

  if (!Array.isArray(records)) {
    throw new Error('Legacy transaction data is not a valid array.');
  }

  return records;
}

function normalizeTransaction(item, userId) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('Invalid legacy transaction record.');
  }

  const amount = Number(item.amount);

  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('A transaction contains an invalid amount.');
  }

  const timestamp = Number(item.ts) || Date.now();

  return {
    ...item,
    id: item.id ? String(item.id) : createId(),
    userId,
    amount,
    createdAt: Number(item.createdAt) || timestamp,
    updatedAt: Number(item.updatedAt) || timestamp,
    deletedAt: item.deletedAt ?? null,
    revision: Number(item.revision) || 1
  };
}

/* ---------- migration ---------- */

export async function migrateLegacyTransactions() {
  const legacyRecords = readLegacyTransactions();
  const db = await openDatabase();

  const transaction = db.transaction(
    [TRANSACTIONS_STORE, METADATA_STORE],
    'readwrite'
  );

  const completion = transactionDone(transaction);

  const transactions = transaction.objectStore(
    TRANSACTIONS_STORE
  );

  const metadata = transaction.objectStore(
    METADATA_STORE
  );

  let result;
  let migrationError = null;

  function fail(error) {
    migrationError = error;

    try {
      transaction.abort();
    } catch {
      // The transaction may already have aborted.
    }
  }

  const markerRequest = metadata.get(MIGRATION_KEY);

  markerRequest.onsuccess = () => {
    try {
      if (markerRequest.result) {
        result = {
          migrated: false,
          alreadyCompleted: true,
          count: markerRequest.result.count || 0,
          userId: markerRequest.result.userId
        };

        return;
      }

      const userRequest = metadata.get(USER_ID_KEY);

      userRequest.onsuccess = () => {
        try {
          const userId =
            userRequest.result?.value || createId();

          const normalized = legacyRecords.map(item =>
            normalizeTransaction(item, userId)
          );

          const ids = normalized.map(item => item.id);

          if (new Set(ids).size !== ids.length) {
            throw new Error(
              'Duplicate transaction IDs found in legacy data.'
            );
          }

          const existingRequest = transactions.getAll();

          existingRequest.onsuccess = () => {
            try {
              const existingIds = new Set(
                existingRequest.result.map(item => item.id)
              );

              const collision = normalized.find(item =>
                existingIds.has(item.id)
              );

              if (collision) {
                throw new Error(
                  `Transaction ID conflict: ${collision.id}. Migration stopped without overwriting data.`
                );
              }

              for (const record of normalized) {
                transactions.add(record);
              }

              metadata.put({
                key: USER_ID_KEY,
                value: userId
              });

              metadata.put({
                key: MIGRATION_KEY,
                completedAt: Date.now(),
                count: normalized.length,
                userId
              });

              result = {
                migrated: true,
                alreadyCompleted: false,
                count: normalized.length,
                userId
              };
            } catch (error) {
              fail(error);
            }
          };
        } catch (error) {
          fail(error);
        }
      };
    } catch (error) {
      fail(error);
    }
  };

  try {
    await completion;

    if (!result) {
      throw new Error('Migration completed without a result.');
    }

    return result;
  } catch (error) {
    throw migrationError || error;
  }
}
