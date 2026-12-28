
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
    throw new Error(
      'Legacy transaction data is not a valid array.'
    );
  }

  return records;
}

function normalizeTransaction(item, userId) {
  if (
    !item ||
    typeof item !== 'object' ||
    Array.isArray(item)
  ) {
    throw new Error(
      'Invalid legacy transaction record.'
    );
  }

  const amount = Number(item.amount);

  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(
      'A transaction contains an invalid amount.'
    );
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

  let result = null;
  let migrationError = null;

  function fail(error) {
    migrationError = error;

    try {
      transaction.abort();
    } catch {
      // The transaction may already have aborted.
    }
  }

  function finalizeMigration(marker, userRecord, existing) {
    try {
      /* ---------- completed migration ---------- */

      if (marker) {
        const markerUserId = marker.userId;
        const storedUserId = userRecord?.value;

        if (
          !markerUserId ||
          !storedUserId ||
          markerUserId !== storedUserId
        ) {
          throw new Error(
            'Migration metadata is inconsistent. Existing data was not modified.'
          );
        }

        const mismatchedRecord = existing.find(
          record => record.userId !== markerUserId
        );

        if (mismatchedRecord) {
          throw new Error(
            'Existing transactions belong to a different local user. Migration stopped without changing data.'
          );
        }

        result = {
          migrated: false,
          alreadyCompleted: true,
          count: marker.count || 0,
          userId: markerUserId
        };

        return;
      }

      /* ---------- determine existing ownership ---------- */

      const existingUserIds = new Set();

      for (const record of existing) {
        if (
          !record ||
          typeof record !== 'object' ||
          !record.id ||
          typeof record.userId !== 'string' ||
          !record.userId
        ) {
          throw new Error(
            'An existing IndexedDB transaction has missing ownership metadata. Migration stopped without modifying data.'
          );
        }

        existingUserIds.add(record.userId);
      }

      if (existingUserIds.size > 1) {
        throw new Error(
          'Multiple local user IDs were found in IndexedDB. Migration stopped to protect existing records.'
        );
      }

      const storedUserId = userRecord?.value || null;
      const existingUserId =
        existingUserIds.size === 1
          ? [...existingUserIds][0]
          : null;

      if (
        storedUserId &&
        existingUserId &&
        storedUserId !== existingUserId
      ) {
        throw new Error(
          'The stored local user ID does not match existing transactions. Migration stopped without changing data.'
        );
      }

      /*
       * Reuse the existing identity whenever possible.
       * Never assign a new identity to records owned by
       * an existing local account.
       */

      const userId =
        storedUserId ||
        existingUserId ||
        createId();

      /* ---------- normalize legacy records ---------- */

      const normalized = legacyRecords.map(item =>
        normalizeTransaction(item, userId)
      );

      const legacyIds = normalized.map(item => item.id);

      if (new Set(legacyIds).size !== legacyIds.length) {
        throw new Error(
          'Duplicate transaction IDs found in legacy data.'
        );
      }

      const existingIds = new Set(
        existing.map(item => item.id)
      );

      const collision = normalized.find(item =>
        existingIds.has(item.id)
      );

      if (collision) {
        throw new Error(
          `Transaction ID conflict: ${collision.id}. Migration stopped without overwriting data.`
        );
      }

      /* ---------- write atomically ---------- */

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
  }

  /* ---------- read migration state ---------- */

  const markerRequest = metadata.get(MIGRATION_KEY);
  const userRequest = metadata.get(USER_ID_KEY);
  const existingRequest = transactions.getAll();

  let markerReady = false;
  let userReady = false;
  let existingReady = false;

  let marker;
  let userRecord;
  let existing;

  function tryFinalize() {
    if (
      !markerReady ||
      !userReady ||
      !existingReady ||
      migrationError
    ) {
      return;
    }

    finalizeMigration(
      marker,
      userRecord,
      existing
    );
  }

  markerRequest.onsuccess = () => {
    marker = markerRequest.result;
    markerReady = true;
    tryFinalize();
  };

  userRequest.onsuccess = () => {
    userRecord = userRequest.result;
    userReady = true;
    tryFinalize();
  };

  existingRequest.onsuccess = () => {
    existing = existingRequest.result;
    existingReady = true;
    tryFinalize();
  };

  markerRequest.onerror = () => {
    fail(markerRequest.error);
  };

  userRequest.onerror = () => {
    fail(userRequest.error);
  };

  existingRequest.onerror = () => {
    fail(existingRequest.error);
  };

  /* ---------- wait for transaction ---------- */

  try {
    await completion;

    if (!result) {
      throw new Error(
        'Migration completed without a result.'
      );
    }

    return result;

  } catch (error) {
    throw migrationError || error;
  }
}
