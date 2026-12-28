
'use strict';

const DB_NAME = 'expense-tracker';
const DB_VERSION = 3;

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

/* ---------- schema validation ---------- */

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
    const {
      name: indexName,
      keyPath,
      unique = false,
      multiEntry = false
    } = indexDefinition;

    if (store.indexNames.contains(indexName)) {
      const existing = store.index(indexName);

      if (
        JSON.stringify(existing.keyPath) !==
          JSON.stringify(keyPath) ||
        existing.unique !== unique ||
        existing.multiEntry !== multiEntry
      ) {
        throw new Error(
          `Incompatible database index: ${name}.${indexName}`
        );
      }

      continue;
    }

    store.createIndex(indexName, keyPath, {
      unique,
      multiEntry
    });
  }

  return store;
}

function upgradeSchema(db, transaction) {
  for (const [name, definition] of Object.entries(SCHEMA)) {
    ensureStore(db, transaction, name, definition);
  }
}

/* ---------- connection management ---------- */

export function openDatabase() {
  if (databasePromise) {
    return databasePromise;
  }

  if (
    typeof indexedDB === 'undefined' ||
    typeof window === 'undefined'
  ) {
    return Promise.reject(
      new Error(
        'IndexedDB is not supported in this environment.'
      )
    );
  }

  const pendingConnection = new Promise((resolve, reject) => {
    const request = indexedDB.open(
      DB_NAME,
      DB_VERSION
    );

    let upgradeError = null;

    request.onupgradeneeded = event => {
      try {
        upgradeSchema(
          event.target.result,
          request.transaction
        );
      } catch (error) {
        upgradeError = error;

        console.error(
          'Database schema upgrade failed:',
          error
        );

        request.transaction.abort();
      }
    };

    request.onsuccess = () => {
      const db = request.result;

      db.onversionchange = () => {
        db.close();

        if (databasePromise === pendingConnection) {
          databasePromise = null;
        }
      };

      db.onclose = () => {
        if (databasePromise === pendingConnection) {
          databasePromise = null;
        }
      };

      resolve(db);
    };

    request.onerror = () => {
      reject(
        upgradeError ||
        request.error ||
        new Error(
          'Could not open the local database.'
        )
      );
    };

    request.onblocked = () => {
      console.warn(
        'Database upgrade is blocked. Close other ExpenseTracker tabs.'
      );
    };
  });

  databasePromise = pendingConnection;

  pendingConnection.catch(() => {
    if (databasePromise === pendingConnection) {
      databasePromise = null;
    }
  });

  return pendingConnection;
}

/* ---------- request helpers ---------- */

export function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error('Database request failed.')
      );
    };
  });
}

/* ---------- transaction helpers ---------- */

export function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve();
    };

    transaction.onabort = () => {
      reject(
        transaction.error ||
        new Error(
          'Database transaction was aborted.'
        )
      );
    };

    /*
     * Do not reject on transaction.onerror.
     *
     * A request error can be prevented by application
     * code, allowing the transaction to continue.
     * Completion or abortion determines the final state.
     */
  });
}

/* ---------- diagnostics ---------- */

export async function getDatabaseInfo() {
  const db = await openDatabase();

  const schema = {};

  for (const storeName of db.objectStoreNames) {
    const transaction = db.transaction(
      storeName,
      'readonly'
    );

    const store = transaction.objectStore(storeName);

    schema[storeName] = {
      keyPath: store.keyPath,
      indexes: Array.from(
        store.indexNames,
        indexName => {
          const index = store.index(indexName);

          return {
            name: index.name,
            keyPath: index.keyPath,
            unique: index.unique,
            multiEntry: index.multiEntry
          };
        }
      )
    };
  }

  return {
    name: db.name,
    version: db.version,
    stores: Array.from(db.objectStoreNames),
    schema
  };
}
