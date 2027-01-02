# Cloud Archival Manager

**Implementation status:** Implemented and deployed to the production Supabase project. The core archive lifecycle has been exercised on the owner's account. This document describes the current implementation, not the original Phase 7A proposal.

## 1. Purpose and data model

The Cloud Archival Manager moves completed historical transaction months from the active encrypted-record layer into immutable, encrypted archive objects in the private Supabase Storage bucket `expense-archives`. It preserves financial history and supports restoration when an archived month needs to become active again.

The system has three related layers:

1. **Active records:** encrypted transaction rows in `public.encrypted_records`, synchronized through the current server-ordered sync protocol (v3).
2. **Archive objects:** encrypted `.etarchive` objects in the private `expense-archives` bucket, stored under the owning user's UUID prefix.
3. **Archive catalogue and retirement state:** `public.archive_manifests` plus the archive retirement/reference metadata and server-side RPC operations.

Transaction content remains encrypted with the account's existing data-encryption key (DEK). The server-side month index is metadata used to enumerate a complete month; it is not a plaintext copy of the transaction.

## 2. Month selection and automatic archival

- A transaction is assigned to a month using its selected transaction date, not its immutable creation timestamp.
- The month index `transaction_month` stores the first day of that month. It is derived by the client after decrypting and validating the transaction.
- Only completed months are eligible. The current Asia/Dhaka calendar month remains active.
- Expense, income, debt, repayment information, timestamps, and deletion state are preserved inside the encrypted archive payload.
- Before archive creation, the client checks account identity, unlocked DEK, synchronization state, pending changes, conflicts, and the month snapshot.
- Automatic archival runs after transaction-store initialization and after relevant successful sync/online/foreground initialization paths. It skips the current month and already committed months. It does not require a user to manually start archival.
- An offline client does not create a new cloud archive.

The month index reveals the calendar month associated with a record. It does not reveal amounts, notes, categories, counterparties, debt details, or transaction contents. Server completeness checks prove completeness of the indexed set; the server cannot independently decrypt the transaction date. The client verifies the date against the index after authenticated decryption.

## 3. Archive object format and cryptography

The archive container uses the `ETARCHIVE` format with versioned metadata. The archive payload is serialized, compressed with gzip, and encrypted using AES-256-GCM with the existing account DEK and a fresh random nonce. Archive-specific additional authenticated data binds the ciphertext to the account, archive, month, and format version.

The archive payload contains the complete transaction records and their synchronization metadata. Financial plaintext is not uploaded as archive content and is not stored in the archive catalogue.

Verification includes:
- SHA-256 of the exact encrypted object bytes;
- object size and manifest metadata;
- successful download/readback;
- AES-GCM authentication and archive AAD validation;
- decompression and payload/schema validation;
- account, archive ID, period, record count, unique record IDs, and source snapshot checks.

The bucket is private. Storage access is scoped to the authenticated account's object prefix. A service-role key is not shipped to the browser.

## 4. Lifecycle and atomic retirement

The archive lifecycle uses manifest states including `preparing`, `uploaded`, `verified`, `committed`, `restored`, and failure/abandonment states.

1. The client builds an archive from a stable, fully indexed month snapshot.
2. It uploads the immutable object and reads it back.
3. It verifies the hash, decrypts/authenticates the archive, and validates the payload against the snapshot.
4. The server rechecks the source snapshot and manifest before commit.
5. The server-side commit operation retires the active encrypted rows atomically and preserves lightweight retirement references required by synchronization and restoration.

The client never deletes active cloud rows as an independent follow-up to an upload. If preparation, upload, verification, or commit fails, the active records remain available. A committed archive is not modified in place; a correction first restores the month, applies the change through the normal revision/CAS synchronization flow, and a later archival run can create a new immutable archive version.

Database guards prevent ordinary writes to committed-month records. The archive commit/restore procedures use a consistent lock order to reduce deadlock risk.

## 5. Restore and archived-month mutations

A committed month must be restored before an edit or deletion can be applied. Backdated additions to a known archived month also trigger restoration first.

Restore validates the downloaded object (including hash, authenticated decryption, decompression, schema, and record identity) before asking the server to atomically restore the month. The server restore operation recreates the active encrypted rows and clears the corresponding retirement references in one database transaction. The client then reconciles the restored records through the existing synchronization flow.

A restore failure must not be treated as a successful mutation. The application must not silently discard an offline edit or overwrite an archive object. If a device is offline and does not know that a month has been archived, a backdated local addition may be queued; when it reconnects, server retirement state must be reconciled and the month restored before that change is accepted into the active synchronized history.

New-device startup also discovers committed archives and hydrates locally missing historical records after the account DEK is recovered. Existing local records are preserved to avoid overwriting local work.

## 6. Account deletion

The archive-aware account-deletion Edge Function removes all Storage objects under the user's archive prefix before deleting archive metadata and the Auth identity. If Storage cleanup fails, deletion does not report completion and the account remains available for retry. Offline devices cannot receive a remote wipe until they reconnect; this limitation is inherent to offline devices.

## 7. Operational and privacy boundaries

- Archive objects remain private and encrypted; no public Storage URL is used.
- The server stores operational metadata (including month, counts, sizes, hashes, state, and object path), not transaction plaintext.
- The month index is intentionally limited metadata and is not a cryptographic proof of the semantic transaction date.
- Archive retention is indefinite until the account owner deletes the account.
- Do not manually delete archive objects, retirement references, or manifests to resolve a failed operation.
- Do not run `supabase db reset` or `supabase db push` against production until migration history has been safely baselined. The production schema was applied manually and the remote CLI migration-history table was found absent during release preparation.

## 8. Implementation and verification status

Implemented components include:
- archive foundation, source-snapshot validation, transaction month index, retirement protocol, restore state, atomic restore, completed-month guards, and lock-order hardening migrations;
- `archive-manager` Edge Function;
- browser archive creation, verification, automatic archival, local catalogue/hydration, restore-before-mutation, and server reconciliation;
- archive-aware account deletion.

Core lifecycle verification performed on the owner's account:
- created and verified a month archive;
- committed retirement and confirmed active rows were retired;
- edited an archived transaction and confirmed full-month restoration;
- created a new immutable archive version after the correction;
- repeated retirement and restoration;
- added a backdated transaction to an archived month and confirmed the month was restored before the new record was synchronized;
- verified automatic archival of a completed month while the current month remained active.

The following additional release tests remain outstanding or deferred and must not be represented as passed:
- new-device recovery and hydration of a committed archive on a clean device;
- interrupted archive download/restore and retry recovery;
- broad concurrency, corruption, and large-archive stress testing;
- comprehensive account-deletion testing with a disposable account.

## 9. Related implementation files

- Client: `js/storage/cloud-archive.js`, `js/storage/cloud-sync.js`, `js/storage/transaction-store.js`
- Edge Function: `supabase/functions/archive-manager/index.ts`
- Account deletion: `supabase/functions/delete-account/index.ts`
- Migrations: `supabase/migrations/202612310003_cloud_archive_foundation.sql` through `supabase/migrations/202612310010_archive_commit_lock_order.sql`
