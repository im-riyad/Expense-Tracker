
'use strict';

import {
  STORES
} from './database.js';

import {
  get,
  getAllByIndex,
  add,
  put
} from './repositories.js';

const USER_ID_KEY = 'local-user-id';
const MIGRATION_KEY = 'migration:localStorage-to-indexeddb:v1';

const STORE = STORES.TRANSACTIONS;

/* ---------- account identity ---------- */

export async function getLocalUserId() {
  const user = await get(
    STORES.METADATA,
    USER_ID_KEY
  );

  if (!user?.value) {
    throw new Error(
      'Local account identity is missing. Complete migration first.'
    );
  }

  return user.value;
}

/* ---------- initialization ---------- */

export async function initializeTransactionStore() {
  const userId = await getLocalUserId();

  const migration = await get(
    STORES.METADATA,
    MIGRATION_KEY
  );

  if (!migration) {
    throw new Error(
      'Transaction migration has not been completed.'
    );
  }

  const records = await getAllByIndex(
    STORE,
    'userId',
    userId
  );

  const activeTransactions = records
    .filter(item => item.deletedAt == null)
    .sort((a, b) => {
      return b.date.localeCompare(a.date)
        || b.ts - a.ts;
    });

  return {
    userId,
    transactions: activeTransactions,
    totalRecords: records.length
  };
}

/* ---------- validation ---------- */

function validateTransaction(data) {
  if (!data || typeof data !== 'object') {
    throw new TypeError(
      'A transaction object is required.'
    );
  }

  const amount = Number(data.amount);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Transaction amount must be positive.');
  }

  if (!['income', 'expense'].includes(data.type)) {
    throw new Error('Invalid transaction type.');
  }

  if (typeof data.date !== 'string' || !data.date) {
    throw new Error('A valid transaction date is required.');
  }

  if (!data.cat || !data.method) {
    throw new Error(
      'Transaction category and payment method are required.'
    );
  }

  return {
    ...data,
    amount
  };
}

/* ---------- create ---------- */

export async function createTransaction(userId, data) {
  const currentUserId = await getLocalUserId();

  if (!userId || userId !== currentUserId) {
    throw new Error('Invalid local account identity.');
  }

  const valid = validateTransaction(data);
  const now = Date.now();

  const record = {
    ...valid,
    id: crypto.randomUUID(),
    userId: currentUserId,
    ts: now,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    revision: 1
  };

  await add(STORE, record);

  return record;
}

/* ---------- update ---------- */

export async function updateTransaction(
  userId,
  transactionId,
  data
) {
  const existing = await get(
    STORE,
    transactionId
  );

  if (!existing || existing.userId !== userId) {
    throw new Error('Transaction not found.');
  }

  if (existing.deletedAt != null) {
    throw new Error('Deleted transactions cannot be edited.');
  }

  const valid = validateTransaction(data);

  const updated = {
    ...existing,
    ...valid,
    id: existing.id,
    userId: existing.userId,
    createdAt: existing.createdAt,
    updatedAt: Date.now(),
    revision: existing.revision + 1
  };

  await put(STORE, updated);

  return updated;
}

/* ---------- soft deletion ---------- */

export async function softDeleteTransaction(
  userId,
  transactionId
) {
  const existing = await get(
    STORE,
    transactionId
  );

  if (!existing || existing.userId !== userId) {
    throw new Error('Transaction not found.');
  }

  if (existing.deletedAt != null) {
    return existing;
  }

  const deleted = {
    ...existing,
    deletedAt: Date.now(),
    updatedAt: Date.now(),
    revision: existing.revision + 1
  };

  await put(STORE, deleted);

  return deleted;
}
