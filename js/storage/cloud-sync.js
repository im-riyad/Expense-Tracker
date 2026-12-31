'use strict';

import { getSupabaseClient } from '../supabase.js';
import { decryptData } from '../crypto.js';
import { getActiveDataKey } from '../key-manager.js';
import { state } from '../core.js';
import { getLocalUserId, initializeTransactionStore } from './transaction-store.js';
import { getAllByIndex } from './repositories.js';
import { STORES, openDatabase, transactionDone } from './database.js';
import { recordMonitoringEvent } from '../monitoring.js';

const STORE = STORES.TRANSACTIONS;

let monthIndexAvailable = true;

function transactionAAD(cloudUserId, recordId) {
  return `ExpenseTracker:transaction:v1:${cloudUserId}:${recordId}`;
}

function toMillis(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function transactionMonthFromDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day) return null;
  return `${value.slice(0, 7)}-01`;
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
    !Number.isInteger(Number(row.server_revision)) ||
    Number(row.server_revision) < 1 ||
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

  if (!financialData || typeof financialData !== 'object' || Array.isArray(financialData)) {
    throw new Error('A cloud transaction could not be decrypted safely.');
  }

  const actualMonth = transactionMonthFromDate(financialData.date);
  if (!actualMonth) {
    throw new Error('Cloud transaction has an invalid authenticated calendar date. Sync stopped safely.');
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
    serverRevision: Number(row.server_revision),
    serverUpdatedAt: toMillis(row.server_updated_at),
    transactionMonth: actualMonth,
    syncPending: false,
    syncConflict: null,
    encrypted: true,
    encryptionVersion: 1,
    payload
  };
}

async function encodeLocalRecord(record, cloudUserId, key) {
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
  const financialData = await decryptData(record.payload, key, true, transactionAAD(cloudUserId, record.id));
  const date = financialData?.date;
  const transactionMonth = transactionMonthFromDate(date);
  if (!transactionMonth) {
    throw new Error('A transaction has an invalid calendar date and cannot be synchronized safely.');
  }

  return {
    user_id: cloudUserId,
    record_id: record.id,
    ciphertext: JSON.stringify(record.payload),
    nonce: record.payload.iv,
    format_version: 1,
    transaction_month: `${date.slice(0, 7)}-01`,
    revision: Number(record.revision) || 1,
    deleted_at: record.deletedAt == null
      ? null
      : new Date(toMillis(record.deletedAt)).toISOString(),
    expected_server_revision: Number.isInteger(Number(record.serverRevision))
      ? Number(record.serverRevision)
      : 0
  };
}

async function replaceLocalRecords(localUserId, originalRecords, replacements) {
  if (!replacements.length) return;

  const db = await openDatabase();
  const transaction = db.transaction(STORE, 'readwrite');
  const completion = transactionDone(transaction);
  const store = transaction.objectStore(STORE);
  const request = store.index('userId').getAll(localUserId);

  request.onsuccess = () => {
    try {
      const current = request.result;
      if (current.length !== originalRecords.length) {
        throw new Error('Local transactions changed during cloud sync. No local changes were committed; synchronization will retry.');
      }

      const originalById = new Map(originalRecords.map(record => [record.id, record]));
      for (const record of current) {
        const original = originalById.get(record.id);
        if (!original || JSON.stringify(record) !== JSON.stringify(original)) {
          throw new Error('A local transaction changed during cloud sync. No local changes were committed; synchronization will retry.');
        }
      }

      for (const record of replacements) store.put(record);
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

async function fetchRemoteRows(client, cloudUserId) {
  const rows = [];
  const pageSize = 500;

  for (let offset = 0; ; offset += pageSize) {
    let result = await client
      .from('encrypted_records')
      .select('user_id,record_id,ciphertext,nonce,format_version,revision,created_at,updated_at,deleted_at,server_revision,server_updated_at,transaction_month')
      .eq('user_id', cloudUserId)
      .order('record_id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (result.error && /transaction_month|column .* does not exist|schema cache/i.test(result.error.message || '')) {
      monthIndexAvailable = false;
      result = await client
        .from('encrypted_records')
        .select('user_id,record_id,ciphertext,nonce,format_version,revision,created_at,updated_at,deleted_at,server_revision,server_updated_at')
        .eq('user_id', cloudUserId)
        .order('record_id', { ascending: true })
        .range(offset, offset + pageSize - 1);
    } else if (!result.error) {
      monthIndexAvailable = true;
    }

    if (result.error) throw new Error(result.error.message);
    rows.push(...(result.data || []));
    if (!result.data || result.data.length < pageSize) break;
  }

  return rows;
}


async function fetchRetiredRows(client, cloudUserId) {
  const rows = [];
  const pageSize = 500;

  for (let offset = 0; ; offset += pageSize) {
    const result = await client
      .from('archive_retired_records')
      .select('user_id,record_id,archive_id,transaction_month,source_revision,source_server_revision,source_deleted_at')
      .eq('user_id', cloudUserId)
      .order('record_id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    // Before the retirement migration is installed, the table legitimately
    // does not exist. Any other failure must stop sync rather than guessing.
    if (result.error) {
      const missingTable =
        result.error.code === '42P01' ||
        result.error.code === 'PGRST205' ||
        /archive_retired_records.*(does not exist|not find)|relation .*archive_retired_records/i.test(result.error.message || '');
      if (missingTable) return [];
      throw new Error('Archive synchronization references could not be checked. Sync stopped safely.');
    }

    rows.push(...(result.data || []));
    if (!result.data || result.data.length < pageSize) break;
  }

  return rows;
}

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
  const localRecords = await getAllByIndex(STORE, 'userId', localUserId);
  const localById = new Map(localRecords.map(record => [record.id, record]));
  const remoteRows = await fetchRemoteRows(client, cloudUserId);
  const retiredRows = await fetchRetiredRows(client, cloudUserId);
  const retiredById = new Map(retiredRows.map(row => [row.record_id, row]));

  // Before comparing/uploading local changes, restore every archived month
  // touched by a pending local record or a locally changed retired record.
  // Restoration itself does not run sync; this invocation restarts once the
  // complete affected month set is active again.
  const restoreMonths = new Set();
  for (const local of localRecords) {
    const retired = retiredById.get(local.id);
    if (retired) {
      const matchesRetiredBaseline =
        Number(local.revision) === Number(retired.source_revision) &&
        Number(local.serverRevision) === Number(retired.source_server_revision) &&
        toMillis(local.deletedAt) === toMillis(retired.source_deleted_at);
      if (local.syncPending === true || !matchesRetiredBaseline) {
        if (typeof retired.transaction_month !== 'string' ||
            !/^\d{4}-\d{2}-01$/.test(retired.transaction_month)) {
          throw new Error('An archived transaction has invalid month metadata. Your local copy is preserved.');
        }
        restoreMonths.add(retired.transaction_month.slice(0, 7));
      }
    }

    if (local.syncPending === true) {
      validatePayload(local.payload, local.payload?.iv);
      const financial = await decryptData(
        local.payload, key, true, transactionAAD(cloudUserId, local.id)
      );
      const month = transactionMonthFromDate(financial?.date);
      if (!month) throw new Error('A pending local transaction has an invalid date. Your local copy is preserved.');
      restoreMonths.add(month.slice(0, 7));
    }
  }

  if (restoreMonths.size) {
    const { restoreArchivedMonth } = await import('./cloud-archive.js');
    let restoredAnyMonth = false;
    for (const month of [...restoreMonths].sort()) {
      const restored = await restoreArchivedMonth(cloudUserId, month, { syncAfterRestore: false });
      const hasRetiredSource = retiredRows.some(row =>
        row.transaction_month === `${month}-01` &&
        localById.has(row.record_id) &&
        (localById.get(row.record_id).syncPending === true ||
          Number(localById.get(row.record_id).revision) !== Number(row.source_revision) ||
          Number(localById.get(row.record_id).serverRevision) !== Number(row.source_server_revision))
      );
      if (hasRetiredSource && !restored) {
        throw new Error('The archived month could not be restored. Your local changes remain preserved; reconnect and retry.');
      }
      if (restored) restoredAnyMonth = true;
    }
    if (restoredAnyMonth) return await performSync(cloudUserId);
  }

  const remoteById = new Map();

  for (const row of remoteRows) {
    const decoded = await decodeCloudRecord(row, localUserId, cloudUserId, key);
    remoteById.set(decoded.id, decoded);
  }

  const replacements = [];
  const uploadCandidates = monthIndexAvailable
    ? remoteRows
        .filter(row => remoteById.get(row.record_id)?.transactionMonth !== row.transaction_month)
        .map(row => remoteById.get(row.record_id))
    : [];
  let conflicts = 0;
  let downloaded = 0;

  // A clean local snapshot is never uploaded over a cloud record. The
  // server's revision is authoritative, including after a long offline period.
  for (const local of localRecords) {
    if (
      local.cryptoUserId !== cloudUserId ||
      local.encrypted !== true ||
      local.encryptionVersion !== 1
    ) {
      throw new Error('A local transaction belongs to another cloud identity or has invalid encryption. Sync stopped safely.');
    }

    const remote = remoteById.get(local.id);
    const retired = retiredById.get(local.id);

    // A committed archive intentionally removes the active ciphertext row.
    // A device with the exact archived baseline keeps its local encrypted
    // copy and treats the retirement reference as the authoritative cloud
    // counterpart. Never re-upload it into PostgreSQL just because it is
    // absent from encrypted_records.
    if (!remote && retired) {
      if (local.syncConflict) continue;

      const retirementMatches =
        Number(local.revision) === Number(retired.source_revision) &&
        Number(local.serverRevision) === Number(retired.source_server_revision) &&
        toMillis(local.deletedAt) === toMillis(retired.source_deleted_at);

      if (local.syncPending === true || !retirementMatches) {
        throw new Error(
          'This device has a local transaction change that predates cloud archival. Your local copy is preserved. Restore that month before synchronizing this change.'
        );
      }

      continue;
    }

    if (local.syncConflict) {
      continue;
    }

    if (local.syncPending === true) {
      uploadCandidates.push(local);
      continue;
    }

    if (remote) {
      const payloadMatches =
        JSON.stringify(local.payload) === JSON.stringify(remote.payload) &&
        Number(local.revision) === remote.revision &&
        toMillis(local.deletedAt) === toMillis(remote.deletedAt);

      const hasServerBaseline =
        Number.isInteger(Number(local.serverRevision)) &&
        Number(local.serverRevision) >= 1;

      if (!hasServerBaseline) {
        if (payloadMatches) {
          // One-time adoption of the server revision for records created
          // before this protocol. Exact ciphertext equality proves no
          // outstanding local edit needs to be uploaded.
          replacements.push(remote);
          downloaded++;
        } else {
          // Older clients did not track pending state. If the local and
          // cloud snapshots differ, preserve both instead of guessing which
          // copy was edited most recently using an unreliable device clock.
          replacements.push({
            ...local,
            syncPending: false,
            syncConflict: {
              detectedAt: Date.now(),
              localRevision: Number(local.revision) || 1,
              cloudServerRevision: remote.serverRevision,
              cloudServerUpdatedAt: remote.serverUpdatedAt,
              cloudPayload: remote.payload,
              cloudRevision: remote.revision,
              cloudUpdatedAt: remote.updatedAt,
              cloudDeletedAt: remote.deletedAt
            }
          });
          conflicts++;
        }
      } else if (
        Number(local.serverRevision) !== remote.serverRevision ||
        !payloadMatches
      ) {
        // A record with an acknowledged baseline and no pending local edit
        // always adopts the server-authoritative version.
        replacements.push(remote);
        downloaded++;
      }
    } else {
      // A local record without a cloud counterpart is uploaded as a new
      // record only when it has not previously been acknowledged by server.
      if (Number(local.serverRevision) > 0) {
        throw new Error('A previously synchronized transaction is missing from the cloud. Sync stopped to prevent accidental data loss.');
      }
      uploadCandidates.push({ ...local, serverRevision: 0, syncPending: true });
    }
  }

  // Include cloud-only transactions and tombstones. If an old cloud row
  // has no month index, its authenticated ciphertext can still be indexed
  // without changing its financial revision.
  for (const [id, remote] of remoteById) {
    if (!localById.has(id)) {
      replacements.push(remote);
      downloaded++;
    }
  }

  if (replacements.length) {
    await replaceLocalRecords(localUserId, localRecords, replacements);
  }

  let uploaded = 0;

  // One record per RPC: a stale revision can reject only that transaction,
  // never roll back an unrelated record in the same batch.
  for (const candidate of uploadCandidates) {
    const payload = await encodeLocalRecord(candidate, cloudUserId, key);
    const result = await client.rpc(monthIndexAvailable ? 'sync_encrypted_records_v3' : 'sync_encrypted_records_v2', {
      p_records: [payload]
    });

    if (result.error) {
      if (result.error.code === '40001') {
        const latestRows = await client
          .from('encrypted_records')
          .select('user_id,record_id,ciphertext,nonce,format_version,revision,created_at,updated_at,deleted_at,server_revision,server_updated_at')
          .eq('user_id', cloudUserId)
          .eq('record_id', candidate.id)
          .limit(1);

        if (latestRows.error) throw new Error(latestRows.error.message);
        const latest = latestRows.data?.[0];
        if (!latest) {
          throw new Error('A transaction sync conflict occurred, but the latest cloud version could not be retrieved. Your local edit remains saved.');
        }

        const latestDecoded = await decodeCloudRecord(latest, localUserId, cloudUserId, key);

        // A previous request may have committed successfully while its
        // response was lost. If the cloud snapshot exactly matches this
        // candidate, treat the retry as an acknowledgement, not a conflict.
        const alreadyCommitted =
          JSON.stringify(candidate.payload) === JSON.stringify(latestDecoded.payload) &&
          Number(candidate.revision) === latestDecoded.revision &&
          toMillis(candidate.deletedAt) === toMillis(latestDecoded.deletedAt);

        if (alreadyCommitted) {
          const latestLocal = await getAllByIndex(STORE, 'userId', localUserId);
          const current = latestLocal.find(record => record.id === candidate.id);
          if (current) {
            const acknowledged = {
              ...current,
              serverRevision: latestDecoded.serverRevision,
              serverUpdatedAt: latestDecoded.serverUpdatedAt,
              syncPending: false,
              syncConflict: null
            };
            await replaceLocalRecords(localUserId, latestLocal, [acknowledged]);
          }
          uploaded++;
          continue;
        }

        const conflictRecord = {
          ...candidate,
          syncPending: false,
          syncConflict: {
            detectedAt: Date.now(),
            localRevision: Number(candidate.revision) || 1,
            cloudServerRevision: latestDecoded.serverRevision,
            cloudServerUpdatedAt: latestDecoded.serverUpdatedAt,
            cloudPayload: latestDecoded.payload,
            cloudRevision: latestDecoded.revision,
            cloudUpdatedAt: latestDecoded.updatedAt,
            cloudDeletedAt: latestDecoded.deletedAt
          }
        };

        // Keep the local edit intact and store the encrypted cloud snapshot
        // alongside it. Neither version is silently discarded.
        const latestLocal = await getAllByIndex(STORE, 'userId', localUserId);
        const current = latestLocal.find(record => record.id === candidate.id);
        if (current) {
          // If the user edited again while this request was in flight,
          // preserve that newest local payload and attach the same cloud
          // conflict snapshot to it rather than replacing it with candidate.
          const preservedConflict = {
            ...current,
            syncPending: false,
            syncConflict: {
              ...conflictRecord.syncConflict,
              localRevision: Number(current.revision) || 1
            }
          };
          await replaceLocalRecords(
            localUserId,
            latestLocal,
            [preservedConflict]
          );
        }
        conflicts++;
        continue;
      }

      throw new Error(result.error.message);
    }

    const acknowledgement = Array.isArray(result.data) ? result.data[0] : null;
    if (
      !acknowledgement ||
      acknowledgement.record_id !== candidate.id ||
      !Number.isInteger(Number(acknowledgement.server_revision))
    ) {
      throw new Error('The cloud acknowledged an invalid transaction sync response. The local copy was kept for retry.');
    }

    const acknowledgedRecord = {
      ...candidate,
      serverRevision: Number(acknowledgement.server_revision),
      serverUpdatedAt: toMillis(acknowledgement.server_updated_at),
      syncPending: false,
      syncConflict: null
    };

    const latestLocal = await getAllByIndex(STORE, 'userId', localUserId);
    const current = latestLocal.find(record => record.id === candidate.id);
    if (current) {
      if (JSON.stringify(current) === JSON.stringify(candidate)) {
        await replaceLocalRecords(localUserId, latestLocal, [acknowledgedRecord]);
      } else {
        // A newer local edit arrived while the submitted snapshot was in
        // flight. Advance only its server baseline; keep its encrypted
        // payload pending so the next CAS is based on the accepted version.
        const newerLocal = {
          ...current,
          serverRevision: Number(acknowledgement.server_revision),
          serverUpdatedAt: toMillis(acknowledgement.server_updated_at),
          syncPending: true
        };
        await replaceLocalRecords(localUserId, latestLocal, [newerLocal]);
      }
    }

    uploaded++;
  }

  if (conflicts) {
    document.dispatchEvent(new CustomEvent('expense-sync-conflict', {
      detail: { count: conflicts }
    }));
  }

  return {
    downloaded,
    uploaded,
    conflicts,
    total: localRecords.length + downloaded
  };
}

let activeSyncPromise = null;
let activeSyncUserId = null;

export function syncTransactions(cloudUserId) {
  if (activeSyncPromise) {
    if (activeSyncUserId !== cloudUserId) {
      return Promise.reject(new Error('Another cloud account synchronization is already running.'));
    }

    let queued;
    queued = activeSyncPromise
      .then(() => performSync(cloudUserId))
      .catch(error => {
        void recordMonitoringEvent('sync_failure', error);
        throw error;
      })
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
  initial = performSync(cloudUserId)
    .catch(error => {
      void recordMonitoringEvent('sync_failure', error);
      throw error;
    })
    .finally(() => {
    if (activeSyncPromise === initial) {
      activeSyncPromise = null;
      activeSyncUserId = null;
    }
  });

  activeSyncPromise = initial;
  return initial;
}

if (typeof window !== 'undefined') {
  let reconnectRefreshPromise = null;

  async function refreshAfterReconnect() {
    const cloudUserId = state.auth?.cloudUserId;
    if (!state.unlocked || !cloudUserId || !navigator.onLine || reconnectRefreshPromise) return;

    reconnectRefreshPromise = (async () => {
      await syncTransactions(cloudUserId);
      if (!state.unlocked || state.auth?.cloudUserId !== cloudUserId) return;
      const refreshed = await initializeTransactionStore(cloudUserId);
      state.items = refreshed.transactions;
      document.dispatchEvent(new CustomEvent('expense-data-changed'));
    })().catch(error => {
      console.warn('ExpenseTracker background sync or automatic archive deferred:', error);
    }).finally(() => {
      reconnectRefreshPromise = null;
    });

    return reconnectRefreshPromise;
  }

  window.addEventListener('online', refreshAfterReconnect);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void refreshAfterReconnect();
    }
  });
}
