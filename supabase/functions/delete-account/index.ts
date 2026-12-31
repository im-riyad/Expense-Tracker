import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_ORIGIN = "https://im-riyad.github.io";

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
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

function getJwtClaims(request: Request): Record<string, unknown> | null {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

async function requireRecentPasswordSession(request: Request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new Error("Sign in with your cloud password before deleting the account.");

  const { data, error } = await admin.auth.getUser(match[1]);
  if (error || !data.user || !data.user.email || !data.user.email_confirmed_at) {
    throw new Error("The verified cloud session is invalid or expired. Sign in again.");
  }

  const claims = getJwtClaims(request);
  const authTime = Number(claims?.auth_time);
  const now = Math.floor(Date.now() / 1000);
  const methods = Array.isArray(claims?.amr) ? claims.amr : [];
  const passwordAuth = methods.some((entry: unknown) =>
    entry && typeof entry === "object" && (entry as { method?: string }).method === "password"
  );

  if (!passwordAuth || !authTime || authTime > now + 30 || now - authTime > 300) {
    throw new Error("Recent cloud-password authentication is required. Enter your password again.");
  }

  return data.user;
}

async function deleteAccount(request: Request) {
  const user = await requireRecentPasswordSession(request);

  // This marker is not visible to clients until completed. It survives auth.users
  // deletion and lets other devices erase their local copy when they reconnect.
  const { error: markerError } = await admin
    .from("account_deletion_tombstones")
    .upsert({ user_id: user.id, status: "pending", completed_at: null });
  if (markerError) throw new Error("Could not prepare account deletion safely.");

  // Remove immutable archive objects before deleting archive metadata or
  // the Auth identity. Never complete deletion while any owned object remains.
  const archivePrefix = user.id;
  const archivePaths: string[] = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await admin.storage.from("expense-archives").list(archivePrefix, {
      limit: 100,
      offset,
      sortBy: { column: "name", order: "asc" }
    });
    if (error) {
      console.error("Archive object listing failed:", error.message);
      throw new Error("Cloud archives could not be enumerated. Your account remains available; retry later.");
    }
    const entries = data || [];
    archivePaths.push(...entries
      .filter(entry => entry.name && entry.id)
      .map(entry => `${archivePrefix}/${entry.name}`));
    if (entries.length < 100) break;
  }

  for (let offset = 0; offset < archivePaths.length; offset += 100) {
    const { error } = await admin.storage.from("expense-archives")
      .remove(archivePaths.slice(offset, offset + 100));
    if (error) {
      console.error("Archive object deletion failed:", error.message);
      throw new Error("Cloud archives could not be fully removed. Your account remains available; retry later.");
    }
  }

  // Remove user-owned application data explicitly. These operations are
  // idempotent; the Auth user is not removed unless every cleanup succeeds.
  const tables = [
    "encrypted_records",
    "archive_retired_records",
    "archive_manifests",
    "key_envelopes",
    "account_profiles",
    "recovery_authorizations",
    "recovery_request_limits"
  ];

  for (const table of tables) {
    const { error } = await admin.from(table).delete().eq("user_id", user.id);
    if (error) {
      console.error("Account data cleanup failed:", { table, code: error.code });
      throw new Error("Account data could not be fully removed. Your account remains available; contact support before retrying.");
    }
  }

  const { error: deleteError } = await admin.auth.admin.deleteUser(user.id, false);
  if (deleteError) {
    console.error("Auth account deletion failed:", deleteError.message);
    throw new Error("The cloud account could not be deleted. Your account remains active; please retry.");
  }

  const { error: completeError } = await admin
    .from("account_deletion_tombstones")
    .update({ status: "completed", completed_at: new Date().toISOString() })
    .eq("user_id", user.id);

  if (completeError) {
    // Auth identity is already gone. Keep the pending marker inaccessible to
    // other devices rather than falsely reporting a completed deletion.
    console.error("Account deletion marker completion failed:", completeError.message);
    throw new Error("Cloud account deletion completed, but device cleanup could not be finalized. Keep this device data intact and contact support.");
  }

  return json(200, { ok: true, deleted: true });
}

async function checkDeletionStatus(body: Record<string, unknown>) {
  const userId = typeof body.userId === "string" ? body.userId : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
    return json(200, { ok: true, deleted: false });
  }

  const { data, error } = await admin
    .from("account_deletion_tombstones")
    .select("status")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error("Account deletion status is temporarily unavailable.");

  let completed = data?.status === "completed";
  if (data?.status === "pending") {
    // Recover safely if the Auth user was deleted but the completion update
    // failed. No personal information is returned by this public status check.
    const { data: existingUser, error: userLookupError } = await admin.auth.admin.getUserById(userId);
    const authUserMissing = !existingUser?.user && (
      !userLookupError ||
      userLookupError.status === 404 ||
      userLookupError.code === "user_not_found"
    );
    if (userLookupError && !authUserMissing) {
      throw new Error("Account deletion status is temporarily unavailable.");
    }
    if (authUserMissing) {
      const { error: finishError } = await admin
        .from("account_deletion_tombstones")
        .update({ status: "completed", completed_at: new Date().toISOString() })
        .eq("user_id", userId)
        .eq("status", "pending");
      if (finishError) throw new Error("Account deletion status is temporarily unavailable.");
      completed = true;
    }
  }
  return json(200, { ok: true, deleted: completed });
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    const origin = request.headers.get("Origin");
    if (origin && origin !== APP_ORIGIN && origin !== "http://localhost:5500") {
      return new Response("Forbidden", { status: 403 });
    }
    return new Response("ok", { headers: corsHeaders });
  }

  const origin = request.headers.get("Origin");
  if (origin && origin !== APP_ORIGIN && origin !== "http://localhost:5500") {
    return json(403, { error: "Origin not allowed." });
  }
  if (request.method !== "POST") return json(405, { error: "Method not allowed." });

  try {
    const body = await request.json();
    if (body?.action === "status") return await checkDeletionStatus(body);
    if (body?.action === "delete") return await deleteAccount(request);
    return json(400, { error: "Invalid account deletion request." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Account deletion failed.";
    const status = /sign in|session|password authentication|verified cloud session/i.test(message) ? 401 : 400;
    return json(status, { error: message });
  }
});
