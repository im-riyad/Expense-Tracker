
'use strict';

const DB_NAME = 'expense-tracker';
const DB_VERSION = 2;

export const STORES = Object.freeze({
  TRANSACTIONS: 'transactions',
  CATEGORIES: 'categories',
  PROFILES: 'profiles',
  SETTINGS: 'settings',
  SYNC_QUEUE: 'sync_queue',
  METADATA: 'metadata',
  KEY_MATERIAL: 'key_material'
});

let databasePromise = null;

/* ---------- schema definition ---------- */

const SCHEMA = {
  [STORES.TRANSACTIONS]: {
    keyPath: 'id',
    indexes: [
      { name: 'userId', keyPath: 'userId' },
      {
        name: 'userUpdatedAt',
        keyPath: ['userId', 'updatedAt']
      },
      {
        name: 'userDeletedAt',
        keyPath: ['userId', 'deletedAt']
      }
    ]
  },

  [STORES.CATEGORIES]: {
    keyPath: 'id',
    indexes: [
      { name: 'userId', keyPath: 'userId' },
      {
        name: 'userUpdatedAt',
        keyPath: ['userId', 'updatedAt']
      }
    ]
  },

  [STORES.PROFILES]: {
    keyPath: 'userId',
    indexes: []
  },

  [STORES.SETTINGS]: {
    keyPath: 'key',
    indexes: []
  },

  [STORES.SYNC_QUEUE]: {
    keyPath: 'id',
    indexes: [
      { name: 'userId', keyPath: 'userId' },
      { name: 'status', keyPath: 'status' },
      { name: 'createdAt', keyPath: 'createdAt' },
      {
        name: 'userStatusCreatedAt',
        keyPath: ['userId', 'status', 'createdAt']
      },
      {
        name: 'userCreatedAt',
        keyPath: ['userId', 'createdAt']
      }
    ]
  },

  [STORES.METADATA]: {
    keyPath: 'key',
    indexes: []
  },

  [STORES.KEY_MATERIAL]: {
    keyPath: 'id',
    indexes: [
      { name: 'userId', keyPath: 'userId' }
    ]
  }
};

/* ---------- schema upgrade helpers ---------- */

function ensureStore(db, transaction, name, definition) {
  let store;

  if (db.objectStoreNames.contains(name)) {
    store = transaction.objectStore(name);

    if (
      JSON.stringify(store.keyPath) !==
      JSON.stringify(definition.keyPath)
    ) {
      throw new Error(
        `Incompatible key path for database store: ${name}`
      );
    }
  } else {
    store = db.createObjectStore(name, {
      keyPath: definition.keyPath
    });
  }

  for (const indexDefinition of definition.indexes) {
    const { name: indexName, keyPath, unique = false } =
      indexDefinition;

    if (store.indexNames.contains(indexName)) {
      const existingIndex = store.index(indexName);

      if (
        JSON.stringify(existingIndex.keyPath) !==
          JSON.stringify(keyPath) ||
        existingIndex.unique !== unique
      ) {
        throw new Error(
          `Incompatible database index: ${name}.${indexName}`
        );
      }

      continue;
    }

    store.createIndex(indexName, keyPath, { unique });
  }

  return store;
}

function upgradeSchema(db, transaction) {
  for (const [storeName, definition] of Object.entries(SCHEMA)) {
    ensureStore(db, transaction, storeName, definition);
  }
}

/* ---------- connection management ---------- */

export function openDatabase() {
  if (databasePromise) {
    return databasePromise;
  }

  if (!('indexedDB' in window)) {
    return Promise.reject(
      new Error('IndexedDB is not supported by this browser.')
    );
  }

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    let upgradeError = null;

    request.onupgradeneeded = event => {
      const db = event.target.result;
      const transaction = request.transaction;

      try {
        upgradeSchema(db, transaction);
      } catch (error) {
        upgradeError = error;
        console.error('Database schema upgrade failed:', error);

        transaction.abort();
      }
    };

    request.onsuccess = () => {
      const db = request.result;

      db.onversionchange = () => {
        db.close();
        databasePromise = null;
      };

      db.onclose = () => {
        databasePromise = null;
      };

      resolve(db);
    };

    request.onerror = () => {
      databasePromise = null;

      reject(
        upgradeError ||
        request.error ||
        new Error('Could not open the local database.')
      );
    };

    request.onblocked = () => {
      console.warn(
        'Database upgrade is blocked by another open connection. Close other application tabs.'
      );
    };
  });

  return databasePromise;
}

/* ---------- transaction helpers ---------- */

export function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);

    request.onerror = () => {
      reject(
        request.error ||
        new Error('Database request failed.')
      );
    };
  });
}

export function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();

    transaction.onabort = () => {
      reject(
        transaction.error ||
        new Error('Database transaction was aborted.')
      );
    };

    transaction.onerror = () => {
      reject(
        transaction.error ||
        new Error('Database transaction failed.')
      );
    };
  });
}

/* ---------- diagnostics ---------- */

export async function getDatabaseInfo() {
  const db = await openDatabase();

  const schema = {};

  for (const storeName of db.objectStoreNames) {
    const transaction = db.transaction(storeName, 'readonly');
    const store = transaction.objectStore(storeName);

    schema[storeName] = {
      keyPath: store.keyPath,
      indexes: Array.from(store.indexNames)
    };
  }

  return {
    name: db.name,
    version: db.version,
    stores: Array.from(db.objectStoreNames),
    schema
  };
}
