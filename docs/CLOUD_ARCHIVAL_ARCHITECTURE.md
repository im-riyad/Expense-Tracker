# Cloud Archival Manager — Architecture (Phase 7A)

Status: **Architecture decision record; archive creation code exists, but archival is not enabled for production and no transaction payloads have been retired.**

## 1. Goals and non-goals

The Cloud Archival Manager moves completed historical months out of the active transaction payload table into private encrypted objects in Supabase Storage. It must preserve the complete financial history, support restoration on another device, and remain independent of the normal sync scheduler.

It does **not** replace the current sync protocol, change the account DEK, change the existing transaction encryption format, or permanently expire financial history.

The first rollout must be feature-gated. No records are archived until the archive-aware sync and restore client is deployed and the compatibility gate is active.

## 2. Existing architecture reviewed

The current application uses:

- IndexedDB for local encrypted transaction records and device-local key material.
- A non-extractable Web Crypto AES-GCM data key (the account DEK) while unlocked.
- Per-transaction AES-256-GCM encryption. Transaction AAD is `ExpenseTracker:transaction:v1:<cloud-user-id>:<record-id>`.
- Supabase PostgreSQL `public.encrypted_records` for cloud ciphertext, nonce, format version, record revision, soft-deletion timestamp, server revision and server-updated timestamp.
- `sync_encrypted_records_v2` for authenticated server-side compare-and-swap (CAS) writes. A stale expected server revision is rejected.
- Client-side sync that downloads/decrypts remote rows, uploads pending local records, preserves conflicts, and deliberately stops if a previously acknowledged cloud record is unexpectedly missing.
- Debt repayments and their timestamps are part of the encrypted transaction data. Soft-deleted transactions remain represented by encrypted tombstones.
- Account recovery restores the same DEK; it does not create a replacement financial key.

### Critical compatibility constraint

The current client expects every previously synchronized record to remain in `encrypted_records`. Simply deleting archived rows would cause existing clients to report a missing-cloud-record safety error. Replacing ciphertext with an archive stub would also be unreadable to old clients.

Therefore, **do not remove or blank transaction ciphertext until the archive-aware sync protocol and minimum-client-version gate are deployed**. This is a hard release dependency, not an optimization.

## 3. Target architecture

Separate the system into three layers:

1. **Active transaction layer** — existing `encrypted_records` and normal sync remain authoritative for current/unarchived records.
2. **Archive object layer** — private Supabase Storage bucket containing one encrypted archive object per account and calendar month.
3. **Archive catalogue/control layer** — PostgreSQL metadata rows, archive lifecycle state, integrity manifest and server-side finalization/restore operations.

The archive manager runs as an explicit background workflow after normal sync has completed. It must not be called from inside the normal per-record sync loop.

### Storage layout

- Private bucket: `expense-archives`.
- Object path: `<auth-user-uuid>/<archive-uuid>.etarchive`.
- Never use a public bucket or public URL.
- Storage RLS must require the first path segment to equal `auth.uid()::text` for read/write/delete.
- PostgreSQL archive metadata must also be owner-scoped by RLS.
- The browser must use the authenticated Supabase client; never ship a service-role key to the PWA.

Use a random archive UUID for each archive attempt. A retry may reuse an archive UUID only when it is resuming the same immutable snapshot; otherwise create a new attempt and leave the previous object untouched until reconciliation.

## 4. Archive selection and snapshot rules

- Partition by the transaction's selected `date` field (calendar month), not by `recordedAt`, `created_at`, or the current device timezone.
- Keep the current month active. Only completed previous calendar months are candidates.
- Include expense, income and debt records. Debt repayment arrays, repayment dates/methods/notes, immutable `recordedAt`, original transaction date, and all other transaction fields must be preserved.
- Include soft-deleted records/tombstones so deletion state is not lost.
- Do not archive any record with a pending local upload, unresolved sync conflict, or missing server acknowledgement.
- A month is eligible only after a successful full sync and a stable server snapshot has been read.
- Archive the exact latest server revision of each selected record. The server must re-check every record's `server_revision` and revision at finalization; if any changed during upload, reject finalization and keep all active rows.
- An archive is immutable after verification. Later edits/deletions use a restore/correction workflow; never silently mutate an already verified archive object.

The snapshot should contain every record in the month, including tombstones. Record IDs and transaction contents belong inside the encrypted archive payload, not in public object names.

## 4A. Server-verifiable month index (required before archive commit)

The encrypted transaction payload contains the authoritative selected transaction date. PostgreSQL cannot decrypt it, so the server cannot independently derive the month from ciphertext.

The rollout therefore adds a minimal `transaction_month` column to `encrypted_records`, containing the first calendar day of the selected transaction month. The client derives this value only after decrypting and validating the transaction date with the account DEK. This metadata exposes the month, but not amounts, notes, categories, people, debt details or transaction IDs beyond the existing row ID.

- Sync protocol v3 requires a valid first-of-month value for every insert/update.
- Existing rows begin with a null month index and are backfilled by v3 synchronization after the client decrypts and validates them.
- An unchanged ciphertext can fill a missing index without advancing the financial server revision.
- An unchanged ciphertext cannot be relabelled to a different month.
- A real transaction-date edit changes the encrypted payload and may update the month index under the existing CAS revision check.
- The archive service enumerates the server's complete indexed set for the requested month and compares it with the client snapshot.
- The archive service also blocks preparation/verification while any account row still has a null month index.
- The client checks the indexed month against the authenticated decrypted date when it reads each row.

**Trust boundary:** this index enables the server to prove completeness of the *indexed set*, not to decrypt or independently prove the semantic date inside ciphertext. The client performs authenticated decryption and checks the index. A compromised client holding the DEK could submit a false month index; the index is not intended to defend against that account-owner threat. The server-side complete-set comparison does prevent a normal or stale client from simply omitting an already-indexed row from an archive snapshot.

No archive can be committed until all rows are indexed, all devices have upgraded to the supported client, and the archive-aware sync/restore and server commit protocol is deployed. The migration adds metadata and sync v3 only; it does not remove or alter any transaction payload.
## 5. Archive file format and compatibility

Use a documented, independently versioned container format with a magic identifier and strict schema validation.

### Container header (readable, non-financial metadata only)

- Magic: `ETARCHIVE`
- `container_version`: integer, initially `1`
- `payload_schema_version`: integer, initially `1`
- `compression`: `gzip`
- `encryption_algorithm`: `AES-256-GCM`
- `aad_version`: integer, initially `1`
- `archive_id`: UUID
- `period`: `YYYY-MM`
- `nonce`: base64url 96-bit nonce
- `ciphertext`: base64url AES-GCM ciphertext including the 128-bit authentication tag

The archive header must not contain names, notes, amounts, categories, people, or transaction IDs. Those are inside the encrypted payload.

### Decrypted payload (before compression)

A UTF-8 JSON document containing:

- `format` and `payload_schema_version`
- `account_id` and `archive_id`
- `period_start` and `period_end`
- `created_at` and snapshot metadata
- `record_count`
- An array of records. Each entry contains the original transaction ID, original record revision, source server revision, cloud created/updated/deleted timestamps, and the complete decrypted transaction data.

Schema changes must be additive where possible. Readers must explicitly support known versions and fail closed on unknown major versions. Never guess a format or partially import an archive. Keep old readers/fixtures for every released format version.

## 6. Compression and encryption

1. Read and validate the server snapshot while the account is unlocked and the active DEK is available.
2. Decrypt each source transaction with the existing per-transaction AAD. Reject the entire archive if any row fails authentication or validation.
3. Serialize the archive payload as UTF-8 JSON.
4. Compress the serialized bytes using gzip **before encryption**. Compressing existing ciphertext would provide little or no benefit.
5. Encrypt the compressed bytes with the existing account DEK using AES-256-GCM, a fresh cryptographically random 96-bit nonce, and a 128-bit tag.
6. Bind the ciphertext with archive-specific AAD containing a fixed domain separator plus account UUID, archive UUID, period, container version and AAD version. This prevents moving an archive between accounts, months or archive IDs.
7. Zero temporary byte buffers where practical and never persist plaintext archive payloads to IndexedDB, logs, telemetry or local files.

Implement archive byte encryption as dedicated helpers using Web Crypto; do not change or reuse the existing transaction AAD. Never generate a new DEK for archives. The same account DEK must decrypt both active transactions and archives after PIN unlock or account recovery.

## 7. Integrity and verification

Use multiple independent checks:

- SHA-256 digest of the exact final encrypted object bytes, calculated before upload and stored in the PostgreSQL manifest.
- Byte length of the encrypted object.
- Expected record count and counts by record type / tombstone state.
- Period boundaries and schema/container versions.
- AES-GCM authentication using archive-specific AAD when reading the object back.
- After decryption/decompression, validate account ID, archive ID, month, record count, unique transaction IDs, record schema and all transaction/debt repayment invariants.
- Compare the verified record ID/revision set with the original server snapshot.

A checksum alone does not prove authenticity; AES-GCM authentication and manifest/snapshot comparisons are also mandatory. A mismatch means the archive is not verified and active cloud records must remain untouched.

## 8. PostgreSQL catalogue

Create an owner-scoped `archive_manifests` table in a later implementation migration. Planned fields:

- `id` UUID primary key (archive ID)
- `user_id` UUID FK to `auth.users` with `ON DELETE CASCADE`
- `period` date or canonical `YYYY-MM` value with unique constraint per user/month for committed archives
- `object_path` text (private bucket path)
- `container_version`, `payload_schema_version`, `aad_version`
- `compression`, `encryption_algorithm`
- `record_count`, `expense_count`, `income_count`, `debt_count`, `tombstone_count`
- `plaintext_bytes`, `compressed_bytes`, `object_bytes`
- `sha256` digest of final encrypted object
- `snapshot_digest` of canonical record IDs + source revisions
- `status`, `created_at`, `verified_at`, `committed_at`, `last_error_code`

Do not store transaction details, email addresses, names, amounts or notes in the catalogue. Detailed record IDs/revisions stay inside the encrypted payload; if the server needs a per-record archive index for sync, use a separate minimal mapping table containing only record UUID, archive UUID and source revision, protected by RLS and never exposed to ordinary client queries.

Suggested lifecycle states:

`preparing → uploaded → verified → committed`

Failure states are retryable and must never imply that active records were removed. A failed attempt can be reconciled or abandoned without affecting the active transaction table.

## 9. Two-phase archive commit

### Phase A — prepare and verify

1. Confirm account identity, DEK unlocked, archive feature enabled and client version supported.
2. Run normal sync; refuse to proceed if sync fails, conflicts exist, or any selected record is pending.
3. Read the eligible month's exact server snapshot and capture source revisions.
4. Build, compress, encrypt and hash the archive.
5. Insert/update a `preparing` manifest.
6. Upload to the private bucket with no overwrite.
7. Download the uploaded object again; compare byte length and SHA-256.
8. Decrypt, authenticate, decompress and validate all records and snapshot digest.
9. Mark the manifest `verified`.

### Phase B — commit

Use a server-side transaction/RPC to lock the selected source rows, confirm all source revisions still match the verified snapshot, confirm the manifest is verified, then transition the source rows to the archive-aware state and mark the manifest committed atomically.

The archive-aware sync protocol must understand archived rows and refuse ordinary edits to them until the relevant month is restored or a correction workflow is used. It must preserve server revision/CAS semantics.

Only after this server-side commit succeeds may the active transaction ciphertext be removed from the hot table. Retain lightweight archive references/tombstones needed by sync and restore. Never perform a client-side sequence of independent deletes.

## 10. Compatibility and rollout gate

Before the first archive is committed:

- Ship archive-aware sync and restore support.
- Introduce a minimum supported client/protocol version check.
- Update the sync RPC so old clients cannot silently overwrite or misinterpret archived records.
- Ensure stale service-worker clients receive an update/reload path before archival is enabled.
- Keep archival feature-flagged off until all compatibility checks pass.
- If a client is too old, block archive operations and explain that the app must update. Do not delete or mutate user data.

This gate is mandatory because current clients treat missing cloud records as a data-loss condition.

## 11. Restore and account deletion requirements

- Restore downloads the private object, verifies SHA-256, authenticates AES-GCM, decompresses and validates the entire archive before writing any transaction.
- Restore is atomic per archive/month; no partial imports.
- Recreate active transaction ciphertext using the original transaction IDs and transaction AAD, with fresh nonces. Preserve financial data, revisions, timestamps and tombstone state.
- Reconcile server revisions using a dedicated archive-aware restore RPC; never bypass CAS with direct client table writes.
- A restored archive must not be double-counted alongside active records.
- Account deletion must remove all Storage objects and archive metadata before deleting the Auth identity. If object cleanup fails, keep deletion pending and retry; do not report complete deletion while archive objects remain.

## 12. Operational safeguards

- Idempotent retries; no object overwrite; no deletion on timeout/unknown result.
- Verify after upload and before commit.
- Retain active records on every failure path.
- Log only archive IDs, state transitions, byte counts and error classes—never plaintext records, keys, tokens or object contents.
- Add storage quota checks and configurable maximum archive size.
- Avoid automatic archive creation during an offline session.
- Keep a manual retry/reconciliation path for incomplete manifests and orphaned objects.
- No archive expiry or automatic permanent deletion. Retention policy is indefinite unless the account owner deletes the account.

## 13. Implementation sequence after 7A

- **7B:** migrations, private bucket and RLS, archive manifest APIs, version gate, archive creation/verification, server-side atomic commit, idempotent cleanup.
- **7C:** local archive catalogue/cache, history integration, restore-before-edit/delete flow, search/report integration and no-double-count rules.
- **7D:** new-device archive discovery and full-history restore after normal account/DEK recovery.
- **7E:** authorization, account isolation, integrity, deletion cleanup, storage limits, retry and monitoring hardening.
- **7F:** tests for concurrent edits, offline devices, stale clients, CAS conflicts, corruption, interrupted uploads, duplicate retries, debt repayments, tombstones, restore, account deletion and large archives.
- **7G:** operational documentation, release checklist and production enablement.

## 14. Decisions for Phase 7A

The recommended defaults are:

- One archive per account per calendar month.
- Current month remains active; previous completed months are eligible.
- Gzip before AES-256-GCM.
- Existing account DEK; archive-specific AAD.
- Private Supabase Storage bucket.
- PostgreSQL manifest with RLS.
- SHA-256 + AES-GCM authentication + count/schema/snapshot verification.
- Two-phase prepare/verify then atomic commit.
- Keep lightweight archive references for sync compatibility.
- Indefinite retention; no automatic archive expiry.
- Feature gate and minimum-client-version enforcement before any active ciphertext is removed.

**Phase 7A is design-only.** No production data, Supabase schema, Storage bucket, sync behavior or encryption code is changed by this document.
