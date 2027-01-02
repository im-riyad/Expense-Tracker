'use strict';

import { getSupabaseClient } from '../supabase.js';
import { decryptData, encryptData } from '../crypto.js';
import { getActiveDataKey } from '../key-manager.js';
import { get, getAllByIndex, bulkPut, put } from './repositories.js';
import { STORES } from './database.js';

const BUCKET = 'expense-archives';
const CONTAINER_VERSION = 1;
const PAYLOAD_SCHEMA_VERSION = 1;
const AAD_VERSION = 1;
const MAX_ARCHIVE_RECORDS = 5000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function getLocalUserId() {
  const identity = await get(STORES.METADATA, 'local-user-id');
  if (!identity?.value || typeof identity.value !== 'string') {
    throw new Error('Local account identity is missing. Complete migration first.');
  }
  return identity.value;
}

function currentDhakaMonth() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date());
  const year = parts.find(part => part.type === 'year')?.value;
  const month = parts.find(part => part.type === 'month')?.value;
  if (!year || !month) throw new Error('Could not determine the current calendar month.');
  return `${year}-${month}`;
}

function monthBounds(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error('Choose a valid archive month.');
  }
  const [year, monthNumber] = month.split('-').map(Number);
  const start = `${month}-01`;
  const next = new Date(Date.UTC(year, monthNumber, 1));
  const end = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`;
  return { start, end };
}

function archiveAAD(userId, archiveId, month) {
  return `ExpenseTracker:archive:v1:${userId}:${archiveId}:${month}:container-1:aad-1`;
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes))
    .map(value => value.toString(16).padStart(2, '0')).join('');
}

async function sha256(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

async function fetchAllCloudRows(client, cloudUserId) {
  const rows = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await client.from('encrypted_records')
      .select('user_id,record_id,ciphertext,nonce,format_version,revision,created_at,updated_at,deleted_at,server_revision,server_updated_at,transaction_month')
      .eq('user_id', cloudUserId)
      .order('record_id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
    if (rows.length > 100000) throw new Error('The account has too many records for a safe archive operation.');
  }
  return rows;
}

function validateCloudRow(row, cloudUserId) {
  if (row.user_id !== cloudUserId || typeof row.record_id !== 'string' ||
      !row.record_id || row.format_version !== 1 ||
      !Number.isSafeInteger(Number(row.revision)) || Number(row.revision) < 1 ||
      !Number.isSafeInteger(Number(row.server_revision)) || Number(row.server_revision) < 1 ||
      typeof row.ciphertext !== 'string' || typeof row.nonce !== 'string') {
    throw new Error('A cloud transaction has invalid metadata. Archive creation stopped safely.');
  }
  let payload;
  try { payload = JSON.parse(row.ciphertext); }
  catch { throw new Error('A cloud transaction has invalid encrypted data.'); }
  if (payload?.algorithm !== 'AES-256-GCM' || ![1, 2].includes(payload.version) ||
      payload.iv !== row.nonce || typeof payload.ciphertext !== 'string') {
    throw new Error('A cloud transaction uses an unsupported encrypted format.');
  }
  return payload;
}

function isInMonth(date, month) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      date.slice(0, 7) !== month) return false;
  const [year, monthNumber, day] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, monthNumber - 1, day));
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === monthNumber - 1 &&
    parsed.getUTCDate() === day;
}

async function invokeLifecycle(client, body) {
  const { data, error } = await client.functions.invoke('archive-manager', { body });
  if (error) throw new Error(error.message || 'Archive service request failed.');
  if (!data?.ok) throw new Error(data?.error || 'Archive service rejected the request.');
  return data;
}

/**
 * Creates and verifies an immutable encrypted monthly archive.
 * This deliberately does not retire, delete, or modify active transaction rows.
 */
/**
 * Commits a previously verified completed-month archive. The server rechecks
 * the immutable object and exact source snapshot before its atomic retirement.
 */
export async function commitMonthlyArchive(cloudUserId, archiveId) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim() ||
      typeof archiveId !== 'string' || !archiveId.trim()) {
    throw new Error('A verified cloud account and archive ID are required.');
  }
  const client = getSupabaseClient();
  const auth = await client.auth.getUser();
  if (auth.error || auth.data.user?.id !== cloudUserId || !auth.data.user.email_confirmed_at) {
    throw new Error('A verified sign-in for this cloud account is required.');
  }
  const { data: manifest, error } = await client.from('archive_manifests')
    .select('id,period,status,record_count')
    .eq('id', archiveId)
    .eq('user_id', cloudUserId)
    .maybeSingle();
  if (error) throw new Error('The archive manifest could not be checked.');
  if (!manifest || manifest.status !== 'verified') {
    throw new Error('Only a verified archive belonging to this account can be committed.');
  }
  const period = String(manifest.period || '').slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || manifest.period !== `${period}-01`) {
    throw new Error('The archive month is invalid.');
  }
  const result = await invokeLifecycle(client, { action: 'commit', archiveId });
  if (result.result?.status !== 'committed' ||
      result.result?.archive_id !== archiveId ||
      Number(result.result?.retired_records) !== Number(manifest.record_count)) {
    throw new Error('The server returned an unexpected retirement result. Refresh the catalogue and inspect the database before retrying.');
  }
  return result.result;
}

export async function createMonthlyArchive(cloudUserId, month) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account is required.');
  }
  const { start, end } = monthBounds(month);
  const client = getSupabaseClient();
  const auth = await client.auth.getUser();
  if (auth.error || auth.data.user?.id !== cloudUserId || !auth.data.user.email_confirmed_at) {
    throw new Error('A verified sign-in for this cloud account is required.');
  }

  const localUserId = await getLocalUserId();
  const localRows = await getAllByIndex(STORES.TRANSACTIONS, 'userId', localUserId);
  const localById = new Map(localRows.map(row => [row.id, row]));
  const cloudRows = await fetchAllCloudRows(client, cloudUserId);
  const key = getActiveDataKey();
  const selected = [];
  const localMonthIds = new Set();

  // Inspect every local encrypted record as well as the cloud snapshot. This
  // catches unsynced/backdated records that do not yet have a cloud row.
  for (const local of localRows) {
    if (local.cryptoUserId !== cloudUserId || local.encrypted !== true ||
        !local.payload || typeof local.id !== 'string') {
      throw new Error('A local transaction has an invalid account or encryption state. Archive creation stopped safely.');
    }
    const localFinancial = await decryptData(
      local.payload,
      key,
      true,
      `ExpenseTracker:transaction:v1:${cloudUserId}:${local.id}`
    );
    if (isInMonth(localFinancial?.date, month)) {
      localMonthIds.add(local.id);
      if (local.syncPending === true || local.syncConflict ||
          Number(local.serverRevision) < 1) {
        throw new Error('This month contains unsynchronized or conflicting local transactions. Synchronize before archiving.');
      }
    }
  }

  for (const row of cloudRows) {
    const payload = validateCloudRow(row, cloudUserId);
    const financial = await decryptData(
      payload,
      key,
      true,
      `ExpenseTracker:transaction:v1:${cloudUserId}:${row.record_id}`
    );
    if (!financial || typeof financial !== 'object' || Array.isArray(financial)) {
      throw new Error('A cloud transaction could not be authenticated.');
    }
    if (!isInMonth(financial.date, month)) {
      if (row.transaction_month === `${month}-01`) {
        throw new Error('The server month index does not match the authenticated transaction date. Archiving is blocked safely.');
      }
      continue;
    }
    if (row.transaction_month !== `${month}-01`) {
      throw new Error('This month has not been fully indexed on the server yet. Synchronize this account again before archiving.');
    }

    const local = localById.get(row.record_id);
    if (!local || local.syncPending === true || local.syncConflict ||
        Number(local.serverRevision) !== Number(row.server_revision) ||
        Number(local.revision) !== Number(row.revision)) {
      throw new Error('This month has unsynchronized or conflicting transactions. Complete synchronization before archiving.');
    }
    if (!['expense', 'income', 'debt'].includes(financial.type)) {
      throw new Error('A transaction in this month has an unsupported type.');
    }

    selected.push({
      source: row,
      financial,
      snapshot: {
        id: row.record_id,
        revision: Number(row.revision),
        serverRevision: Number(row.server_revision)
      }
    });
  }

  const cloudMonthIds = new Set(selected.map(item => item.source.record_id));
  if (localMonthIds.size !== cloudMonthIds.size ||
      [...localMonthIds].some(id => !cloudMonthIds.has(id))) {
    throw new Error('The local and cloud transaction sets for this month do not match. Synchronize again before archiving.');
  }

  if (selected.length === 0) throw new Error('There are no cloud transactions in this month to archive.');
  if (selected.length > MAX_ARCHIVE_RECORDS) {
    throw new Error('This month exceeds the current safe archive size limit.');
  }

  // Keep the current calendar month active. Older months only.
  if (month >= currentDhakaMonth()) {
    throw new Error('Only completed previous months can be archived.');
  }

  const records = selected.map(item => item.source);
  const expenseCount = selected.filter(item => item.financial.type === 'expense').length;
  const incomeCount = selected.filter(item => item.financial.type === 'income').length;
  const debtCount = selected.filter(item => item.financial.type === 'debt').length;
  const tombstoneCount = selected.filter(item => item.source.deleted_at != null).length;
  const snapshot = selected.map(item => item.snapshot).sort((a, b) => a.id.localeCompare(b.id));
  const snapshotDigest = await sha256(encoder.encode(JSON.stringify(snapshot)));

  const archiveId = crypto.randomUUID();
  const payload = {
    format: 'ETARCHIVE',
    payload_schema_version: PAYLOAD_SCHEMA_VERSION,
    account_id: cloudUserId,
    archive_id: archiveId,
    period: month,
    period_start: start,
    period_end_exclusive: end,
    created_at: new Date().toISOString(),
    record_count: records.length,
    records,
    snapshot
  };

  const plaintext = encoder.encode(JSON.stringify(payload));
  const compressedStream = new Blob([plaintext]).stream().pipeThrough(new CompressionStream('gzip'));
  const compressed = new Uint8Array(await new Response(compressedStream).arrayBuffer());
  const encrypted = await encryptData(
    Array.from(compressed),
    key,
    archiveAAD(cloudUserId, archiveId, month)
  );

  const container = {
    magic: 'ETARCHIVE',
    container_version: CONTAINER_VERSION,
    payload_schema_version: PAYLOAD_SCHEMA_VERSION,
    aad_version: AAD_VERSION,
    compression: 'gzip',
    encryption: 'AES-256-GCM',
    archive_id: archiveId,
    period: month,
    nonce: encrypted.iv,
    ciphertext: encrypted.ciphertext
  };
  const objectBytes = encoder.encode(JSON.stringify(container));
  const objectDigest = await sha256(objectBytes);

  await invokeLifecycle(client, {
    action: 'prepare',
    archiveId,
    period: month,
    recordCount: records.length,
    expenseCount,
    incomeCount,
    debtCount,
    tombstoneCount,
    plaintextBytes: plaintext.byteLength,
    compressedBytes: compressed.byteLength,
    records: snapshot
  });

  const objectPath = `${cloudUserId}/${archiveId}.etarchive`;
  const { error: uploadError } = await client.storage.from(BUCKET).upload(
    objectPath,
    new Blob([objectBytes], { type: 'application/octet-stream' }),
    { contentType: 'application/octet-stream', upsert: false }
  );
  if (uploadError) throw new Error('The encrypted archive upload failed. Active transactions remain unchanged.');

  await invokeLifecycle(client, {
    action: 'uploaded',
    archiveId,
    sha256: objectDigest,
    objectBytes: objectBytes.byteLength
  });

  // Read the object back from Storage, then verify checksum, AES-GCM tag,
  // archive identity, decompression, payload schema and complete snapshot.
  const { data: downloaded, error: downloadError } = await client.storage.from(BUCKET).download(objectPath);
  if (downloadError || !downloaded) throw new Error('The uploaded archive could not be read back for verification.');
  const readBack = new Uint8Array(await downloaded.arrayBuffer());
  if (await sha256(readBack) !== objectDigest) throw new Error('Archive read-back checksum verification failed.');

  const decodedContainer = JSON.parse(decoder.decode(readBack));
  if (decodedContainer.magic !== 'ETARCHIVE' || decodedContainer.container_version !== CONTAINER_VERSION ||
      decodedContainer.payload_schema_version !== PAYLOAD_SCHEMA_VERSION ||
      decodedContainer.aad_version !== AAD_VERSION || decodedContainer.archive_id !== archiveId ||
      decodedContainer.period !== month || decodedContainer.compression !== 'gzip' ||
      decodedContainer.encryption !== 'AES-256-GCM') {
    throw new Error('Archive container metadata verification failed.');
  }

  const decryptedBytes = await decryptData({
    version: 2,
    algorithm: 'AES-256-GCM',
    iv: decodedContainer.nonce,
    ciphertext: decodedContainer.ciphertext,
    aad: null
  }, key, false, archiveAAD(cloudUserId, archiveId, month));
  const compressedBytes = Uint8Array.from(JSON.parse(decryptedBytes));
  const decompressedStream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const restoredPlaintext = await new Response(decompressedStream).arrayBuffer();
  const restored = JSON.parse(decoder.decode(restoredPlaintext));

  if (restored.format !== 'ETARCHIVE' || restored.account_id !== cloudUserId ||
      restored.archive_id !== archiveId || restored.period !== month ||
      restored.record_count !== records.length || !Array.isArray(restored.records) ||
      restored.records.length !== records.length ||
      JSON.stringify(restored.snapshot) !== JSON.stringify(snapshot) ||
      restored.records.some(row => {
        const expected = snapshot.find(item => item.id === row.record_id);
        return !expected || Number(row.revision) !== expected.revision ||
          Number(row.server_revision) !== expected.serverRevision;
      }) ||
      new Set(restored.records.map(row => row.record_id)).size !== records.length ||
      await sha256(encoder.encode(JSON.stringify(restored.snapshot))) !== snapshotDigest) {
    throw new Error('Decrypted archive payload verification failed.');
  }

  await invokeLifecycle(client, {
    action: 'verified',
    archiveId,
    verification: {
      authenticated: true,
      schemaValid: true,
      snapshotMatched: true
    }
  });

  return {
    archiveId,
    period: month,
    recordCount: records.length,
    objectBytes: objectBytes.byteLength,
    sha256: objectDigest,
    status: 'verified'
  };
}



let automaticArchivePromise = null;
let automaticArchiveUserId = null;

/**
 * Archives completed months automatically after the active device has
 * synchronized and initialized its encrypted transaction store.
 *
 * A failed preparation, verification, upload, or retirement leaves active
 * transaction rows untouched. The current Dhaka calendar month is excluded.
 */
export function archiveCompletedMonthsAutomatically(cloudUserId) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    return Promise.reject(new Error('A verified cloud account is required for automatic archival.'));
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return Promise.resolve({ archived: [] });
  }
  if (automaticArchivePromise) {
    if (automaticArchiveUserId !== cloudUserId) {
      return Promise.reject(new Error('Automatic archival for another account is already running.'));
    }
    return automaticArchivePromise;
  }

  automaticArchiveUserId = cloudUserId;
  const run = (async () => {
    const client = getSupabaseClient();
    const auth = await client.auth.getUser();
    if (auth.error || auth.data.user?.id !== cloudUserId || !auth.data.user.email_confirmed_at) {
      throw new Error('A verified sign-in is required for automatic archival.');
    }

    const currentMonth = currentDhakaMonth();
    const activeRows = await fetchAllCloudRows(client, cloudUserId);
    const completedMonths = [...new Set(activeRows
      .map(row => row.transaction_month)
      .filter(period =>
        typeof period === 'string' &&
        /^\d{4}-(0[1-9]|1[0-2])-01$/.test(period) &&
        period.slice(0, 7) < currentMonth
      )
      .map(period => period.slice(0, 7))
    )].sort();

    const archived = [];
    for (const month of completedMonths) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) break;
      try {
        const period = `${month}-01`;
        const { data: manifests, error: catalogueError } = await client
          .from('archive_manifests')
          .select('id,status,created_at')
          .eq('user_id', cloudUserId)
          .eq('period', period)
          .order('created_at', { ascending: false })
          .limit(20);
        if (catalogueError) throw new Error('The archive catalogue could not be checked.');

        // A committed version is authoritative. Never create a second
        // archive while the month is still marked committed.
        if ((manifests || []).some(item => item.status === 'committed')) continue;

        let committedResult = null;
        const verified = (manifests || []).find(item => item.status === 'verified');
        if (verified) {
          try {
            committedResult = await commitMonthlyArchive(cloudUserId, verified.id);
          } catch (commitError) {
            // A response may be lost after the database commit. Recheck
            // server state before considering a fresh immutable version.
            const { data: refreshed, error: refreshError } = await client
              .from('archive_manifests')
              .select('id,status')
              .eq('id', verified.id)
              .eq('user_id', cloudUserId)
              .maybeSingle();
            if (refreshError) throw commitError;
            if (refreshed?.status === 'committed') {
              committedResult = { archive_id: verified.id, status: 'committed' };
            } else {
              console.warn(`Retrying automatic archive preparation for ${month} with a fresh snapshot:`, commitError);
            }
          }
        }

        if (!committedResult) {
          const created = await createMonthlyArchive(cloudUserId, month);
          committedResult = await commitMonthlyArchive(cloudUserId, created.archiveId);
        }

        if (committedResult?.status !== 'committed') {
          throw new Error('The archive service did not confirm commitment.');
        }

        await put(STORES.METADATA, {
          key: `archive-month:${cloudUserId}:${month}`,
          cloudUserId,
          period,
          archiveId: committedResult.archive_id,
          status: 'committed'
        });
        archived.push(month);
      } catch (error) {
        // Archival is maintenance, not a reason to block access to finances.
        // The server retirement RPC is atomic, so failed attempts preserve
        // the active source rows for a later online retry.
        console.warn(`Automatic archival deferred for ${month}; active records were preserved:`, error);
      }
    }

    return { archived };
  })();

  automaticArchivePromise = run.finally(() => {
    if (automaticArchivePromise === wrapped) {
      automaticArchivePromise = null;
      automaticArchiveUserId = null;
    }
  });
  const wrapped = automaticArchivePromise;
  return wrapped;
}

/**
 * Restores a committed month before any local mutation can target it.
 * The archive object remains immutable; the server rehydrates the original
 * ciphertext rows from the client-verified payload and retained source refs.
 */
export async function restoreArchivedMonth(cloudUserId, month, { syncAfterRestore = true } = {}) {
  if (typeof cloudUserId !== 'string' || !cloudUserId.trim()) {
    throw new Error('A verified cloud account is required to restore archived transactions.');
  }
  const { data: userResult, error: userError } = await getSupabaseClient().auth.getUser();
  if (userError || userResult.user?.id !== cloudUserId) {
    throw new Error('The active cloud account could not be verified for archive restoration.');
  }

  const client = getSupabaseClient();
  const period = `${month}-01`;
  const { data: manifest, error: manifestError } = await client
    .from('archive_manifests')
    .select('id,period,status,object_path,object_bytes,sha256,snapshot_digest,record_count')
    .eq('user_id', cloudUserId)
    .eq('period', period)
    .eq('status', 'committed')
    .maybeSingle();

  if (manifestError) throw new Error('The archive catalogue could not be checked. Reconnect and retry.');
  if (!manifest) {
    // A previous restore may have committed on the server while its response
    // or subsequent client sync was interrupted. Reconcile that state instead
    // of leaving this device permanently marked as archived.
    const { data: restoredManifest, error: restoredError } = await client
      .from('archive_manifests')
      .select('id,period,status')
      .eq('user_id', cloudUserId)
      .eq('period', period)
      .eq('status', 'restored')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (restoredError) throw new Error('The archive restoration state could not be checked. Reconnect and retry.');
    if (!restoredManifest) return false;
    if (syncAfterRestore) {
      const { syncTransactions } = await import('./cloud-sync.js');
      await syncTransactions(cloudUserId);
    }
    await put(STORES.METADATA, {
      key: `archive-month:${cloudUserId}:${month}`,
      cloudUserId,
      period,
      archiveId: restoredManifest.id,
      status: 'restored'
    });
    return false;
  }

  const expectedPath = `${cloudUserId}/${manifest.id}.etarchive`;
  if (manifest.object_path !== expectedPath || !Number.isSafeInteger(Number(manifest.record_count)) ||
      Number(manifest.record_count) < 1 || Number(manifest.record_count) > MAX_ARCHIVE_RECORDS) {
    throw new Error('The archive manifest is invalid. No transaction was changed.');
  }

  const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(expectedPath);
  if (downloadError || !blob) throw new Error('The archived month could not be downloaded. Reconnect before editing it.');
  const objectBytes = new Uint8Array(await blob.arrayBuffer());
  if (objectBytes.byteLength !== Number(manifest.object_bytes) ||
      await sha256(objectBytes) !== manifest.sha256) {
    throw new Error('The archive failed its integrity check. No transaction was changed.');
  }

  const container = JSON.parse(decoder.decode(objectBytes));
  if (container.magic !== 'ETARCHIVE' || container.container_version !== CONTAINER_VERSION ||
      container.payload_schema_version !== PAYLOAD_SCHEMA_VERSION || container.aad_version !== AAD_VERSION ||
      container.archive_id !== manifest.id || container.period !== month ||
      container.compression !== 'gzip' || container.encryption !== 'AES-256-GCM') {
    throw new Error('The archive format or identity is invalid. No transaction was changed.');
  }

  const key = getActiveDataKey();
  const decryptedText = await decryptData({
    version: 2,
    algorithm: 'AES-256-GCM',
    iv: container.nonce,
    ciphertext: container.ciphertext,
    aad: null
  }, key, false, archiveAAD(cloudUserId, manifest.id, month));
  const compressed = Uint8Array.from(JSON.parse(decryptedText));
  const decompressed = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const payload = JSON.parse(decoder.decode(await new Response(decompressed).arrayBuffer()));

  if (payload.format !== 'ETARCHIVE' || payload.account_id !== cloudUserId ||
      payload.archive_id !== manifest.id || payload.period !== month ||
      payload.record_count !== Number(manifest.record_count) ||
      !Array.isArray(payload.records) || payload.records.length !== Number(manifest.record_count) ||
      !Array.isArray(payload.snapshot) || payload.snapshot.length !== payload.records.length) {
    throw new Error('The decrypted archive contents are incomplete or do not match the manifest.');
  }

  const canonicalSnapshot = [...payload.snapshot].sort((a, b) => a.id.localeCompare(b.id));
  const snapshot = new Map(canonicalSnapshot.map(item => [item.id, item]));
  if (snapshot.size !== payload.records.length ||
      await sha256(encoder.encode(JSON.stringify(canonicalSnapshot))) !== manifest.snapshot_digest) {
    throw new Error('The archive source snapshot digest does not match. No transaction was restored.');
  }

  const seenIds = new Set();
  const records = [];
  for (const row of payload.records) {
    const source = snapshot.get(row?.record_id);
    if (!row || !source || seenIds.has(row.record_id) ||
        row.user_id !== cloudUserId || row.transaction_month !== period ||
        row.format_version !== 1 ||
        !Number.isSafeInteger(Number(row.revision)) || Number(row.revision) < 1 ||
        !Number.isSafeInteger(Number(row.server_revision)) || Number(row.server_revision) < 1 ||
        Number(row.revision) !== Number(source.revision) ||
        Number(row.server_revision) !== Number(source.serverRevision) ||
        typeof row.ciphertext !== 'string' || typeof row.nonce !== 'string') {
      throw new Error('The archive source revisions or record metadata do not match. No transaction was restored.');
    }
    seenIds.add(row.record_id);
    let encryptedPayload;
    try { encryptedPayload = JSON.parse(row.ciphertext); }
    catch { throw new Error('An archived transaction has invalid encrypted data. No transaction was restored.'); }
    if (encryptedPayload?.algorithm !== 'AES-256-GCM' ||
        ![1, 2].includes(encryptedPayload.version) ||
        encryptedPayload.iv !== row.nonce ||
        typeof encryptedPayload.ciphertext !== 'string') {
      throw new Error('An archived transaction has unsupported encryption metadata. No transaction was restored.');
    }
    const financial = await decryptData(encryptedPayload, key, true,
      `ExpenseTracker:transaction:v1:${cloudUserId}:${row.record_id}`);
    if (!isInMonth(financial?.date, month)) {
      throw new Error('An archived transaction has an invalid authenticated date. No transaction was restored.');
    }
    records.push({
      record_id: row.record_id,
      ciphertext: row.ciphertext,
      nonce: row.nonce,
      format_version: row.format_version,
      revision: Number(row.revision),
      created_at: row.created_at,
      updated_at: row.updated_at,
      deleted_at: row.deleted_at,
      server_revision: Number(row.server_revision),
      server_updated_at: row.server_updated_at,
      transaction_month: row.transaction_month
    });
  }

  await invokeLifecycle(client, { action: 'restore', archiveId: manifest.id, records });

  // Reconcile the restored server snapshot into IndexedDB before the caller
  // applies its edit/delete/backdated create.
  if (syncAfterRestore) {
    const { syncTransactions } = await import('./cloud-sync.js');
    await syncTransactions(cloudUserId);
  }
  await put(STORES.METADATA, {
    key: `archive-month:${cloudUserId}:${month}`,
    cloudUserId,
    period,
    archiveId: manifest.id,
    status: 'restored'
  });
  return true;
}


/**
 * Downloads committed archives to a newly recovered device without restoring
 * their ciphertext to the active PostgreSQL transaction table. Existing local
 * records are never overwritten by this bootstrap path.
 */
export async function restoreCommittedArchivesLocally(cloudUserId, localUserId) {
  if (!cloudUserId || !localUserId) throw new Error('Verified account identities are required for archive recovery.');
  const existing = await getAllByIndex(STORES.TRANSACTIONS, 'userId', localUserId);
  const existingIds = new Set(existing.map(row => row.id));

  // An already provisioned device may unlock its locally encrypted history
  // while offline. The PIN and DEK have been verified by the caller before
  // this function runs; additionally bind every local row to both identities.
  // Do not attempt cloud archive hydration until connectivity is available.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const hasTrustedLocalHistory = existing.length > 0 && existing.every(row =>
      row.userId === localUserId &&
      row.cryptoUserId === cloudUserId &&
      row.encrypted === true &&
      row.payload &&
      typeof row.id === 'string' &&
      row.id.length > 0
    );
    if (hasTrustedLocalHistory) return 0;
    throw new Error('Connect to the internet to verify this cloud account and restore its financial history on this device.');
  }

  const client = getSupabaseClient();
  const { data: authData, error: authError } = await client.auth.getUser();
  if (authError || authData.user?.id !== cloudUserId || !authData.user.email_confirmed_at) {
    throw new Error('The verified cloud account could not be confirmed for archive recovery.');
  }
  const manifests = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await client.from('archive_manifests')
      .select('id,period,object_path,object_bytes,sha256,snapshot_digest,record_count,status')
      .eq('user_id', cloudUserId).eq('status', 'committed')
      .order('period', { ascending: true }).range(offset, offset + 99);
    if (error) throw new Error('The committed archive catalogue could not be loaded. No local records were changed.');
    manifests.push(...(data || []));
    if (!data || data.length < 100) break;
    if (manifests.length > 1200) throw new Error('The archive catalogue exceeds the supported recovery limit.');
  }

  const key = getActiveDataKey();
  const recovered = [];
  const hydrationMarkers = [];
  const seenArchiveIds = new Set();

  for (const manifest of manifests) {
    const month = typeof manifest.period === 'string' ? manifest.period.slice(0, 7) : '';
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || manifest.period !== `${month}-01` ||
        manifest.object_path !== `${cloudUserId}/${manifest.id}.etarchive` ||
        !Number.isSafeInteger(Number(manifest.record_count)) || Number(manifest.record_count) < 1 ||
        Number(manifest.record_count) > MAX_ARCHIVE_RECORDS || seenArchiveIds.has(manifest.id)) {
      throw new Error('A committed archive manifest is invalid. Local recovery stopped without overwriting data.');
    }
    seenArchiveIds.add(manifest.id);
    const markerKey = `archive-hydrated:${cloudUserId}:${manifest.id}`;
    const marker = await get(STORES.METADATA, markerKey);
    if (marker?.sha256 === manifest.sha256 && Array.isArray(marker.recordIds) &&
        marker.recordIds.length === Number(manifest.record_count) &&
        marker.recordIds.every(id => existingIds.has(id))) {
      continue;
    }

    const { data: blob, error: downloadError } = await client.storage.from(BUCKET).download(manifest.object_path);
    if (downloadError || !blob) throw new Error(`Could not download archived history for ${month}. Reconnect and retry recovery.`);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength !== Number(manifest.object_bytes) || await sha256(bytes) !== manifest.sha256) {
      throw new Error(`Archived history for ${month} failed its integrity check. No local records were changed.`);
    }

    const container = JSON.parse(decoder.decode(bytes));
    if (container.magic !== 'ETARCHIVE' || container.container_version !== CONTAINER_VERSION ||
        container.payload_schema_version !== PAYLOAD_SCHEMA_VERSION || container.aad_version !== AAD_VERSION ||
        container.archive_id !== manifest.id || container.period !== month ||
        container.compression !== 'gzip' || container.encryption !== 'AES-256-GCM') {
      throw new Error(`Archived history for ${month} has an unsupported format. Recovery stopped safely.`);
    }
    const decryptedText = await decryptData({
      version: 2, algorithm: 'AES-256-GCM', iv: container.nonce,
      ciphertext: container.ciphertext, aad: null
    }, key, false, archiveAAD(cloudUserId, manifest.id, month));
    const compressed = Uint8Array.from(JSON.parse(decryptedText));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
    const payload = JSON.parse(decoder.decode(await new Response(stream).arrayBuffer()));

    if (payload.format !== 'ETARCHIVE' || payload.account_id !== cloudUserId ||
        payload.archive_id !== manifest.id || payload.period !== month ||
        payload.record_count !== Number(manifest.record_count) ||
        !Array.isArray(payload.records) || payload.records.length !== Number(manifest.record_count) ||
        !Array.isArray(payload.snapshot) || payload.snapshot.length !== payload.records.length) {
      throw new Error(`Archived history for ${month} is incomplete. Recovery stopped safely.`);
    }
    const canonicalSnapshot = [...payload.snapshot].sort((a, b) => a.id.localeCompare(b.id));
    const snapshot = new Map(canonicalSnapshot.map(item => [item.id, item]));
    if (snapshot.size !== payload.records.length ||
        await sha256(encoder.encode(JSON.stringify(canonicalSnapshot))) !== manifest.snapshot_digest) {
      throw new Error(`Archived history for ${month} failed its source snapshot check.`);
    }
    const archiveRecordIds = new Set();

    for (const row of payload.records) {
      if (!row || row.user_id !== cloudUserId || row.transaction_month !== manifest.period ||
          typeof row.record_id !== 'string' || !row.record_id || archiveRecordIds.has(row.record_id) ||
          !Number.isSafeInteger(Number(row.revision)) || Number(row.revision) < 1 ||
          !Number.isSafeInteger(Number(row.server_revision)) || Number(row.server_revision) < 1 ||
          row.format_version !== 1 || typeof row.ciphertext !== 'string' || typeof row.nonce !== 'string') {
        throw new Error(`An archived transaction in ${month} has invalid metadata. Recovery stopped safely.`);
      }
      archiveRecordIds.add(row.record_id);
      const source = snapshot.get(row.record_id);
      if (!source || Number(row.revision) !== Number(source.revision) ||
          Number(row.server_revision) !== Number(source.serverRevision)) {
        throw new Error(`Archived transaction revisions for ${month} do not match the snapshot.`);
      }
      const encryptedPayload = JSON.parse(row.ciphertext);
      if (encryptedPayload?.algorithm !== 'AES-256-GCM' || encryptedPayload.iv !== row.nonce ||
          ![1, 2].includes(encryptedPayload.version) || typeof encryptedPayload.ciphertext !== 'string') {
        throw new Error(`Archived transaction encryption metadata for ${month} is invalid.`);
      }
      // Existing local rows may contain legitimate offline edits. Never
      // overwrite or block them here; the retired-record sync protocol will
      // compare their source revisions and require cloud restoration if needed.
      if (existingIds.has(row.record_id)) continue;
      const financial = await decryptData(encryptedPayload, key, true,
        `ExpenseTracker:transaction:v1:${cloudUserId}:${row.record_id}`);
      if (!isInMonth(financial?.date, month)) {
        throw new Error(`An archived transaction has an incorrect date for ${month}. Recovery stopped safely.`);
      }
      const createdAt = Date.parse(row.created_at) || Date.now();
      const updatedAt = Date.parse(row.updated_at) || createdAt;
      const deletedAt = row.deleted_at == null ? null : (Date.parse(row.deleted_at) || null);
      recovered.push({
        id: row.record_id, userId: localUserId, cryptoUserId: cloudUserId,
        ts: createdAt,
        createdAt, updatedAt, deletedAt,
        revision: Number(row.revision),
        serverRevision: Number(row.server_revision),
        serverUpdatedAt: Date.parse(row.server_updated_at) || 0,
        syncPending: false, syncConflict: null, encrypted: true,
        encryptionVersion: 1, payload: encryptedPayload
      });
      existingIds.add(row.record_id);
    }
    hydrationMarkers.push({ key: markerKey, cloudUserId, archiveId: manifest.id,
      sha256: manifest.sha256, recordIds: [...archiveRecordIds] });
  }

  if (recovered.length) await bulkPut(STORES.TRANSACTIONS, recovered);
  for (const manifest of manifests) {
    await put(STORES.METADATA, {
      key: `archive-month:${cloudUserId}:${String(manifest.period).slice(0, 7)}`,
      cloudUserId,
      period: manifest.period,
      archiveId: manifest.id,
      status: 'committed',
      sha256: manifest.sha256
    });
  }
  for (const marker of hydrationMarkers) await put(STORES.METADATA, marker);
  return recovered.length;
}
