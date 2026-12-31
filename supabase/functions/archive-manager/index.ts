import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_ORIGIN = "https://im-riyad.github.io";
const BUCKET = "expense-archives";

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const corsHeaders = {
  "Access-Control-Allow-Origin": APP_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin"
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isMonth(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return false;
  const [year, month] = value.split("-").map(Number);
  return year >= 2000 && year <= 9999 && month >= 1 && month <= 12;
}


function currentDhakaMonth(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(new Date());
  const year = parts.find(part => part.type === "year")?.value;
  const month = parts.find(part => part.type === "month")?.value;
  if (!year || !month) throw new Error("Could not determine the current calendar month.");
  return `${year}-${month}`;
}

function isCompletedMonth(value: string): boolean {
  return value < currentDhakaMonth();
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

async function authenticate(request: Request) {
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const { data, error } = await admin.auth.getUser(match[1]);
  if (error || !data.user || !data.user.email_confirmed_at) return null;
  return data.user;
}

async function getManifest(userId: string, archiveId: string) {
  const { data, error } = await admin
    .from("archive_manifests")
    .select("*")
    .eq("id", archiveId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Archive metadata is temporarily unavailable.");
  if (!data) throw new Error("Archive attempt was not found.");
  return data;
}

async function prepare(userId: string, body: Record<string, unknown>) {
  const { archiveId, period, recordCount, expenseCount, incomeCount, debtCount, tombstoneCount,
    plaintextBytes, compressedBytes, records } = body;

  if (!isUuid(archiveId) || !isMonth(period)) {
    return json(400, { ok: false, error: "A valid archive ID and YYYY-MM period are required." });
  }
  if (!isCompletedMonth(period)) {
    return json(409, { ok: false, error: "Only a fully completed previous month can be archived." });
  }
  if (![recordCount, expenseCount, incomeCount, debtCount, tombstoneCount, plaintextBytes, compressedBytes]
    .every(isCount) || !Array.isArray(records) || records.length !== recordCount ||
    records.length > 5000) {
    return json(400, { ok: false, error: "Archive snapshot metadata is invalid or exceeds the supported record limit." });
  }
  if (recordCount !== expenseCount + incomeCount + debtCount || tombstoneCount > recordCount) {
    return json(400, { ok: false, error: "Archive record counts are inconsistent." });
  }

  // The server cannot inspect transaction dates because financial payloads are
  // encrypted with the user's DEK. The client selects the calendar month after
  // decrypting locally; this endpoint independently proves that every supplied
  // source ID/revision still exists unchanged in the authoritative cloud layer.
  const snapshot = new Map<string, { revision: number; serverRevision: number }>();
  for (const entry of records) {
    if (!entry || typeof entry !== "object") {
      return json(400, { ok: false, error: "Archive source snapshot is invalid." });
    }
    const item = entry as Record<string, unknown>;
    if (!isUuid(item.id) || !Number.isSafeInteger(item.revision) ||
        Number(item.revision) < 1 || !Number.isSafeInteger(item.serverRevision) ||
        Number(item.serverRevision) < 1 || snapshot.has(item.id)) {
      return json(400, { ok: false, error: "Archive source snapshot contains invalid or duplicate records." });
    }
    snapshot.set(item.id, { revision: Number(item.revision), serverRevision: Number(item.serverRevision) });
  }

  const ids = [...snapshot.keys()].sort();
  const canonicalSnapshot = ids.map(id => ({
    id,
    revision: snapshot.get(id)!.revision,
    serverRevision: snapshot.get(id)!.serverRevision
  }));
  const digestBytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(canonicalSnapshot))
  );
  const actualSnapshotDigest = Array.from(new Uint8Array(digestBytes))
    .map(byte => byte.toString(16).padStart(2, "0")).join("");

  // Fetch in bounded batches and compare every revision with the current
  // server-authoritative row. No archive manifest is created on mismatch.
  const serverRows: Array<{ record_id: string; revision: number; server_revision: number }> = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    const { data, error } = await admin.from("encrypted_records")
      .select("record_id,revision,server_revision")
      .eq("user_id", userId)
      .in("record_id", batch);
    if (error) {
      console.error("Archive source snapshot lookup failed:", error.code);
      return json(503, { ok: false, error: "The cloud transaction snapshot could not be verified. Retry later." });
    }
    serverRows.push(...(data || []));
  }

  if (serverRows.length !== recordCount ||
      serverRows.some(row => {
        const expected = snapshot.get(row.record_id);
        return !expected || Number(row.revision) !== expected.revision ||
          Number(row.server_revision) !== expected.serverRevision;
      })) {
    return json(409, { ok: false, error: "Cloud transactions changed or are missing. Synchronize again before creating this archive." });
  }

  // The month index lets the server independently enumerate the complete
  // candidate set. Matching only the client-supplied IDs is not sufficient:
  // a malicious or stale client could otherwise omit a transaction.
  const indexedIds: string[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await admin.from("encrypted_records")
      .select("record_id")
      .eq("user_id", userId)
      .eq("transaction_month", `${period}-01`)
      .order("record_id", { ascending: true })
      .range(offset, offset + 499);
    if (error) {
      console.error("Archive month index lookup failed:", error.code);
      return json(503, { ok: false, error: "The server month index could not be verified. Retry later." });
    }
    indexedIds.push(...(data || []).map(row => row.record_id));
    if (!data || data.length < 500) break;
    if (indexedIds.length > 5000) {
      return json(409, { ok: false, error: "This month exceeds the supported archive size." });
    }
  }
  const { count: unindexedCount, error: unindexedError } = await admin.from("encrypted_records")
    .select("record_id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("transaction_month", null);
  if (unindexedError || (unindexedCount || 0) > 0) {
    return json(409, { ok: false, error: "Some account transactions still need their server month index. Synchronize all devices before archiving." });
  }

  const suppliedIds = [...snapshot.keys()].sort();
  if (indexedIds.length !== suppliedIds.length ||
      indexedIds.some((id, index) => id !== suppliedIds[index])) {
    return json(409, { ok: false, error: "The supplied archive does not contain the complete server-indexed month. No records were archived." });
  }

  const objectPath = `${userId}/${archiveId}.etarchive`;
  const { data, error } = await admin.from("archive_manifests").insert({
    id: archiveId,
    user_id: userId,
    period: `${period}-01`,
    status: "preparing",
    object_path: objectPath,
    record_count: recordCount,
    expense_count: expenseCount,
    income_count: incomeCount,
    debt_count: debtCount,
    tombstone_count: tombstoneCount,
    plaintext_bytes: plaintextBytes,
    compressed_bytes: compressedBytes,
    snapshot_digest: actualSnapshotDigest,
    source_snapshot: canonicalSnapshot
  }).select("id, period, status, object_path, record_count, expense_count, income_count, debt_count, tombstone_count, snapshot_digest, created_at")
    .single();

  if (error || !data) {
    if (error?.code === "23505") return json(409, { ok: false, error: "This archive attempt ID already exists." });
    console.error("Archive manifest preparation failed:", error?.code);
    return json(500, { ok: false, error: "Could not prepare the archive manifest." });
  }
  return json(200, { ok: true, manifest: data });
}

async function verifyStoredSourceSnapshot(userId: string, manifest: Record<string, unknown>) {
  const sourceSnapshot = manifest.source_snapshot;
  if (!Array.isArray(sourceSnapshot) || sourceSnapshot.length !== manifest.record_count) {
    return false;
  }
  const expected = new Map<string, { revision: number; serverRevision: number }>();
  for (const entry of sourceSnapshot) {
    if (!entry || typeof entry !== "object") return false;
    const item = entry as Record<string, unknown>;
    if (!isUuid(item.id) || !Number.isSafeInteger(item.revision) ||
        Number(item.revision) < 1 || !Number.isSafeInteger(item.serverRevision) ||
        Number(item.serverRevision) < 1 || expected.has(item.id)) return false;
    expected.set(item.id, { revision: Number(item.revision), serverRevision: Number(item.serverRevision) });
  }

  const ids = [...expected.keys()];
  const actual: Array<{ record_id: string; revision: number; server_revision: number }> = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const { data, error } = await admin.from("encrypted_records")
      .select("record_id,revision,server_revision")
      .eq("user_id", userId)
      .in("record_id", ids.slice(offset, offset + 200));
    if (error) throw new Error("Archive source revalidation is temporarily unavailable.");
    actual.push(...(data || []));
  }
  if (actual.length !== expected.size || !actual.every(row => {
    const item = expected.get(row.record_id);
    return item && item.revision === Number(row.revision) &&
      item.serverRevision === Number(row.server_revision);
  })) return false;

  // Re-enumerate the full indexed month on every lifecycle transition so a
  // transaction added after prepare cannot be silently omitted from the archive.
  const period = String(manifest.period || "").slice(0, 7);
  if (!isMonth(period)) return false;
  const indexedIds: string[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await admin.from("encrypted_records")
      .select("record_id")
      .eq("user_id", userId)
      .eq("transaction_month", `${period}-01`)
      .order("record_id", { ascending: true })
      .range(offset, offset + 499);
    if (error) throw new Error("Archive month completeness could not be revalidated.");
    indexedIds.push(...(data || []).map(row => row.record_id));
    if (!data || data.length < 500) break;
    if (indexedIds.length > 5000) return false;
  }
  const { count: unindexedCount, error: unindexedError } = await admin.from("encrypted_records")
    .select("record_id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("transaction_month", null);
  if (unindexedError || (unindexedCount || 0) > 0) return false;

  const expectedIds = [...expected.keys()].sort();
  return indexedIds.length === expectedIds.length &&
    indexedIds.every((id, index) => id === expectedIds[index]);
}

async function markUploaded(userId: string, body: Record<string, unknown>) {
  const archiveId = body.archiveId;
  const sha256 = body.sha256;
  const objectBytes = body.objectBytes;
  if (!isUuid(archiveId) || !isDigest(sha256) || !isCount(objectBytes) || objectBytes < 1) {
    return json(400, { ok: false, error: "Archive upload metadata is invalid." });
  }

  const manifest = await getManifest(userId, archiveId);
  if (manifest.status !== "preparing") {
    return json(409, { ok: false, error: "Only a preparing archive can be marked uploaded." });
  }
  if (!(await verifyStoredSourceSnapshot(userId, manifest))) {
    return json(409, { ok: false, error: "Source transactions changed during archive upload. The archive cannot be verified." });
  }
  const expectedPath = `${userId}/${archiveId}.etarchive`;
  if (manifest.object_path !== expectedPath) {
    return json(409, { ok: false, error: "Archive object path does not match its manifest." });
  }

  const { data: blob, error: downloadError } = await admin.storage.from(BUCKET).download(expectedPath);
  if (downloadError || !blob) {
    return json(409, { ok: false, error: "The uploaded archive object could not be read back." });
  }
  const bytes = await blob.arrayBuffer();
  if (bytes.byteLength !== objectBytes) {
    return json(409, { ok: false, error: "Uploaded archive size does not match the manifest." });
  }
  const digestBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const actualDigest = Array.from(new Uint8Array(digestBuffer))
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
  if (actualDigest !== sha256) {
    return json(409, { ok: false, error: "Uploaded archive checksum verification failed." });
  }

  const now = new Date().toISOString();
  const { data, error } = await admin.from("archive_manifests")
    .update({ status: "uploaded", object_bytes: objectBytes, sha256, uploaded_at: now, updated_at: now })
    .eq("id", archiveId).eq("user_id", userId).eq("status", "preparing")
    .select("id, period, status, object_path, object_bytes, sha256, uploaded_at")
    .maybeSingle();
  if (error || !data) return json(409, { ok: false, error: "Archive upload state changed; refresh the archive catalogue." });
  return json(200, { ok: true, manifest: data });
}

async function commitArchive(userId: string, body: Record<string, unknown>) {
  const archiveId = body.archiveId;
  if (!isUuid(archiveId)) {
    return json(400, { ok: false, error: "A valid archive ID is required." });
  }

  const manifest = await getManifest(userId, archiveId);
  if (!isCompletedMonth(String(manifest.period || "").slice(0, 7))) {
    return json(409, { ok: false, error: "The server will not retire transactions from the current or a future month." });
  }
  if (manifest.status !== "verified" || !manifest.verified_at ||
      !manifest.object_path || !manifest.object_bytes || !manifest.sha256) {
    return json(409, { ok: false, error: "Only a fully verified archive can be committed." });
  }

  if (!(await verifyStoredSourceSnapshot(userId, manifest))) {
    return json(409, { ok: false, error: "Source transactions changed. No data was retired." });
  }

  // Re-read the exact immutable object immediately before the atomic database
  // transition. The SQL function then rechecks and locks the complete source
  // set and writes retirement references before deleting ciphertext.
  const expectedPath = `${userId}/${archiveId}.etarchive`;
  if (manifest.object_path !== expectedPath) {
    return json(409, { ok: false, error: "Archive object path does not match its manifest." });
  }
  const { data: blob, error: downloadError } = await admin.storage.from(BUCKET).download(expectedPath);
  if (downloadError || !blob) {
    return json(409, { ok: false, error: "The verified archive object is unavailable. No data was retired." });
  }
  const bytes = await blob.arrayBuffer();
  if (bytes.byteLength !== Number(manifest.object_bytes)) {
    return json(409, { ok: false, error: "Archive object size changed. No data was retired." });
  }
  const digestBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const actualDigest = Array.from(new Uint8Array(digestBuffer))
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
  if (actualDigest !== manifest.sha256) {
    return json(409, { ok: false, error: "Archive object checksum changed. No data was retired." });
  }

  const { data, error } = await admin.rpc("commit_month_archive", {
    p_archive_id: archiveId
  });
  if (error || !data || data.status !== "committed") {
    console.error("Atomic archive commitment rejected:", error?.code || "invalid_result");
    return json(409, { ok: false, error: "The server refused archive commitment. Original transaction data was not intentionally retired; refresh and investigate before retrying." });
  }
  return json(200, { ok: true, result: data });
}

async function restoreArchive(userId: string, body: Record<string, unknown>) {
  const archiveId = body.archiveId;
  const records = body.records;
  if (!isUuid(archiveId) || !Array.isArray(records) || records.length > 5000) {
    return json(400, { ok: false, error: "A valid archive ID and restore record list are required." });
  }

  const manifest = await getManifest(userId, archiveId);
  if (manifest.status !== "committed" || !manifest.object_path ||
      !manifest.object_bytes || !manifest.sha256 ||
      records.length !== Number(manifest.record_count)) {
    return json(409, { ok: false, error: "The committed archive or supplied restore set is incomplete." });
  }

  const expectedPath = `${userId}/${archiveId}.etarchive`;
  if (manifest.object_path !== expectedPath) {
    return json(409, { ok: false, error: "Archive object path does not match its manifest." });
  }
  const { data: blob, error: downloadError } = await admin.storage.from(BUCKET).download(expectedPath);
  if (downloadError || !blob) {
    return json(409, { ok: false, error: "The original archive object is unavailable. Restore was not started." });
  }
  const bytes = await blob.arrayBuffer();
  if (bytes.byteLength !== Number(manifest.object_bytes)) {
    return json(409, { ok: false, error: "Archive object size changed. Restore was refused." });
  }
  const digestBuffer = await crypto.subtle.digest("SHA-256", bytes);
  const actualDigest = Array.from(new Uint8Array(digestBuffer))
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
  if (actualDigest !== manifest.sha256) {
    return json(409, { ok: false, error: "Archive checksum verification failed. Restore was refused." });
  }

  const { data, error } = await admin.rpc("restore_month_archive", {
    p_archive_id: archiveId,
    p_records: records
  });
  if (error || !data || data.status !== "restored") {
    console.error("Atomic archive restoration rejected:", error?.code || "invalid_result");
    return json(409, { ok: false, error: "The server refused restoration. The archive object remains unchanged." });
  }
  return json(200, { ok: true, result: data });
}

async function markVerified(userId: string, body: Record<string, unknown>) {
  const archiveId = body.archiveId;
  const verification = body.verification;
  if (!isUuid(archiveId) || !verification || typeof verification !== "object" ||
      (verification as Record<string, unknown>).authenticated !== true ||
      (verification as Record<string, unknown>).schemaValid !== true ||
      (verification as Record<string, unknown>).snapshotMatched !== true) {
    return json(400, { ok: false, error: "Successful archive authentication and validation are required." });
  }

  const manifest = await getManifest(userId, archiveId);
  if (manifest.status !== "uploaded") {
    return json(409, { ok: false, error: "Only an uploaded archive can be marked verified." });
  }
  if (!(await verifyStoredSourceSnapshot(userId, manifest))) {
    return json(409, { ok: false, error: "Source transactions changed before archive verification. Create a fresh archive after synchronization." });
  }

  // The browser holds the account DEK, so it performs AES-GCM authentication
  // and decrypted-payload validation. The server independently checked the
  // exact uploaded object's size and SHA-256 in the preceding transition.
  const now = new Date().toISOString();
  const { data, error } = await admin.from("archive_manifests")
    .update({ status: "verified", verified_at: now, updated_at: now, last_error_code: null })
    .eq("id", archiveId).eq("user_id", userId).eq("status", "uploaded")
    .select("id, period, status, object_path, object_bytes, sha256, record_count, verified_at")
    .maybeSingle();
  if (error || !data) return json(409, { ok: false, error: "Archive verification state changed; refresh the archive catalogue." });
  return json(200, { ok: true, manifest: data });
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("Origin");
  if (origin && origin !== APP_ORIGIN && origin !== "http://localhost:5500") {
    return json(403, { ok: false, error: "Origin not allowed." });
  }
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json(405, { ok: false, error: "Method not allowed." });

  try {
    const user = await authenticate(request);
    if (!user) return json(401, { ok: false, error: "A verified cloud sign-in is required." });
    const body = await request.json().catch(() => ({}));
    switch (body?.action) {
      case "prepare":
        return await prepare(user.id, body);
      case "uploaded":
        return await markUploaded(user.id, body);
      case "verified":
        return await markVerified(user.id, body);
      case "commit":
        return await commitArchive(user.id, body);
      case "restore":
        return await restoreArchive(user.id, body);
      default:
        return json(400, { ok: false, error: "Unsupported archive lifecycle action." });
    }
  } catch (error) {
    console.error("Archive lifecycle request failed:", error instanceof Error ? error.message : "unknown");
    return json(500, { ok: false, error: "Archive operation failed safely. No active transaction data was changed." });
  }
});
