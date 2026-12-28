
'use strict';

import {
  STORES,
  openDatabase,
  requestToPromise,
  transactionDone
} from './database.js';

/* ---------- validation ---------- */

function validateStore(storeName) {
  if (!Object.values(STORES).includes(storeName)) {
    throw new Error(
      `Unknown database store: ${storeName}`
    );
  }
}

function validateRecord(record) {
  if (
    !record ||
    typeof record !== 'object' ||
    Array.isArray(record)
  ) {
    throw new TypeError(
      'A valid record object is required.'
    );
  }
}

/* ---------- transaction executor ---------- */

async function execute(storeName, mode, operation) {
  validateStore(storeName);

  const db = await openDatabase();

  let transaction;

  try {
    transaction = db.transaction(
      storeName,
      mode
    );
  } catch (error) {
    throw new Error(
      `Could not start ${mode} transaction for ${storeName}: ${error.message}`
    );
  }

  const completion = transactionDone(transaction);

  try {
    const store = transaction.objectStore(storeName);

    /*
     * Invoke the operation immediately while the
     * IndexedDB transaction is active.
     *
     * Operations must schedule their IDB requests
     * synchronously and must not perform unrelated
     * asynchronous work inside the transaction.
     */

    const operationResult = operation(store);

    /*
     * Attach handlers to both promises immediately.
     * A successful request alone does not mean the
     * IndexedDB transaction has committed.
     */

    const [result] = await Promise.all([
      Promise.resolve(operationResult),
      completion
    ]);

    return result;

  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // It may already have completed or aborted.
    }

    await completion.catch(() => {});

    throw error;
  }
}

/* ---------- read operations ---------- */

export async function get(storeName, key) {
  return execute(
    storeName,
    'readonly',
    store => requestToPromise(
      store.get(key)
    )
  );
}

export async function getAll(storeName, query) {
  return execute(
    storeName,
    'readonly',
    store => requestToPromise(
      query === undefined
        ? store.getAll()
        : store.getAll(query)
    )
  );
}

export async function getByIndex(
  storeName,
  indexName,
  query
) {
  return execute(
    storeName,
    'readonly',
    store => {
      if (!store.indexNames.contains(indexName)) {
        throw new Error(
          `Unknown index: ${indexName}`
        );
      }

      return requestToPromise(
        store.index(indexName).get(query)
      );
    }
  );
}

export async function getAllByIndex(
  storeName,
  indexName,
  query
) {
  return execute(
    storeName,
    'readonly',
    store => {
      if (!store.indexNames.contains(indexName)) {
        throw new Error(
          `Unknown index: ${indexName}`
        );
      }

      return requestToPromise(
        store.index(indexName).getAll(query)
      );
    }
  );
}

/* ---------- write operations ---------- */

export async function put(storeName, record) {
  validateRecord(record);

  return execute(
    storeName,
    'readwrite',
    store => requestToPromise(
      store.put(record)
    )
  );
}

export async function add(storeName, record) {
  validateRecord(record);

  return execute(
    storeName,
    'readwrite',
    store => requestToPromise(
      store.add(record)
    )
  );
}

export async function bulkPut(storeName, records) {
  if (!Array.isArray(records)) {
    throw new TypeError(
      'Records must be an array.'
    );
  }

  if (records.length === 0) {
    return [];
  }

  for (const record of records) {
    validateRecord(record);
  }

  return execute(
    storeName,
    'readwrite',
    store => {
      /*
       * Schedule every write synchronously before
       * awaiting any request.
       */

      const requests = records.map(record =>
        requestToPromise(
          store.put(record)
        )
      );

      return Promise.all(requests);
    }
  );
}

export async function deleteRecord(storeName, key) {
  return execute(
    storeName,
    'readwrite',
    store => requestToPromise(
      store.delete(key)
    )
  );
}

/* ---------- utility operations ---------- */

export async function count(storeName, query) {
  return execute(
    storeName,
    'readonly',
    store => requestToPromise(
      query === undefined
        ? store.count()
        : store.count(query)
    )
  );
}
