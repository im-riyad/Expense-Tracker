import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RECOVERY_PRIVATE_KEY = Deno.env.get("RECOVERY_PRIVATE_KEY")!;
const RECOVERY_KEY_ID = "expense-tracker-recovery-rsa3072-v1";
const APP_ORIGIN = "https://im-riyad.github.io";
const APP_URL = "https://im-riyad.github.io/ExpenseTracker/";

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

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function pemToBytes(pem: string): Uint8Array {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  const match = normalized.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/);
  if (!match) throw new Error("Recovery private key must be an unencrypted PKCS#8 PEM.");
  return base64ToBytes(match[1].replace(/\s/g, ""));
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function getAuthenticatedUser(request: Request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new Error("A signed-in cloud session is required.");
  const { data, error } = await admin.auth.getUser(match[1]);
  if (error || !data.user) throw new Error("The cloud session is invalid or expired.");
  if (!data.user.email || !data.user.email_confirmed_at) {
    throw new Error("The account email must be verified before recovery.");
  }
  return data.user;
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

async function redeemPasswordAuthorizedKey(request: Request, user: { id: string }) {
  const claims = getJwtClaims(request);
  const now = Math.floor(Date.now() / 1000);
  const methods = Array.isArray(claims?.amr) ? claims.amr : [];
  const passwordAuthTimes = methods
    .filter((entry: unknown) =>
      entry && typeof entry === "object" && (entry as { method?: string }).method === "password"
    )
    .map((entry: unknown) => {
      const value = (entry as { timestamp?: unknown }).timestamp;
      if (typeof value === "number") return value;
      if (typeof value !== "string") return Number.NaN;
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return numeric;
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Number.NaN;
    })
    .filter((timestamp: number) => Number.isFinite(timestamp));
  const passwordAuthTime = passwordAuthTimes.length
    ? Math.max(...passwordAuthTimes)
    : 0;

  // getAuthenticatedUser has already verified the JWT with Supabase Auth.
  // Supabase records the authentication time on the password AMR entry;
  // do not depend on a separate auth_time claim being present.
  // Email OTP and magic-link AMR entries cannot satisfy this check.
  if (!passwordAuthTime || passwordAuthTime > now + 30 || now - passwordAuthTime > 300) {
    throw new Error("Recent cloud-password authentication is required. Enter your cloud password again.");
  }

  const { data: envelopeRow, error: envelopeError } = await admin
    .from("key_envelopes")
    .select("encrypted_key")
    .eq("user_id", user.id)
    .eq("envelope_type", "recovery")
    .eq("key_version", 1)
    .maybeSingle();

  if (envelopeError) throw new Error("Could not read the account recovery envelope.");
  if (!envelopeRow?.encrypted_key) throw new Error("No encryption recovery key is available for this account.");

  const envelope = typeof envelopeRow.encrypted_key === "string"
    ? JSON.parse(envelopeRow.encrypted_key)
    : envelopeRow.encrypted_key;

  if (
    envelope?.type !== "recovery-wrapped-dek" ||
    envelope?.algorithm !== "RSA-OAEP-SHA256" ||
    envelope?.keyId !== RECOVERY_KEY_ID ||
    envelope?.version !== 1 ||
    typeof envelope?.encryptedKey !== "string"
  ) {
    throw new Error("The stored recovery envelope is not supported.");
  }

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(RECOVERY_PRIVATE_KEY),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["decrypt"]
  );

  const rawKey = new Uint8Array(await crypto.subtle.decrypt(
    { name: "RSA-OAEP" },
    privateKey,
    base64ToBytes(envelope.encryptedKey)
  ));

  if (rawKey.length !== 32) {
    rawKey.fill(0);
    throw new Error("Recovered encryption key has an invalid length.");
  }

  const encoded = btoa(String.fromCharCode(...rawKey));
  rawKey.fill(0);
  return json(200, { ok: true, dataKey: encoded, keyVersion: 1 });
}

async function requestRecovery(user: { id: string; email?: string }) {
  if (!user.email) throw new Error("The verified account email is unavailable.");

  // Enforce an account-scoped rolling limit inside PostgreSQL. The RPC locks
  // the user's limiter row, so concurrent requests cannot bypass the limit.
  const { data: rateLimit, error: rateLimitError } = await admin.rpc(
    "consume_recovery_request_slot",
    { p_user_id: user.id }
  );

  if (rateLimitError) {
    console.error("Recovery rate-limit check failed:", {
      code: rateLimitError.code,
      message: rateLimitError.message
    });
    throw new Error("Recovery requests are temporarily unavailable. Please try again later.");
  }

  if (!rateLimit?.allowed) {
    const retryAfter = Number(rateLimit?.retry_after_seconds) || 60;
    return new Response(JSON.stringify({
      ok: false,
      error: "Too many recovery requests. Please wait before trying again.",
      retryAfterSeconds: retryAfter
    }), {
      status: 429,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Retry-After": String(retryAfter)
      }
    });
  }

  // Expired challenge cleanup is best-effort, but surface database failures
  // instead of silently pretending cleanup succeeded.
  const { error: cleanupError } = await admin
    .from("recovery_authorizations")
    .delete()
    .eq("user_id", user.id)
    .lt("expires_at", new Date().toISOString());

  if (cleanupError) {
    console.error("Expired recovery challenge cleanup failed:", {
      code: cleanupError.code,
      message: cleanupError.message
    });
    throw new Error("Recovery requests are temporarily unavailable. Please try again later.");
  }

  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const { error: insertError } = await admin
    .from("recovery_authorizations")
    .insert({
      user_id: user.id,
      token_hash: tokenHash,
      expires_at: expiresAt
    });

  if (insertError) throw insertError;

  // The browser sends this opaque challenge through Supabase's configured
  // email magic-link flow. The link itself authenticates the mailbox owner;
  // this additional challenge is short-lived and single-use.
  return json(200, {
    ok: true,
    challenge: token,
    expiresInSeconds: 600,
    message: "Recovery challenge created. Continue with the email verification step."
  });
}

async function cancelRecovery(user: { id: string }, token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("The recovery challenge is invalid.");
  }

  const tokenHash = await sha256Hex(token);
  const { data, error } = await admin
    .from("recovery_authorizations")
    .delete()
    .eq("user_id", user.id)
    .eq("token_hash", tokenHash)
    .is("used_at", null)
    .select("id")
    .maybeSingle();

  if (error) throw error;
  return json(200, { ok: true, cancelled: Boolean(data) });
}

async function redeemRecovery(user: { id: string }, token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("The recovery link is invalid or expired.");

  const tokenHash = await sha256Hex(token);

  const { data: authorization, error: lookupError } = await admin
    .from("recovery_authorizations")
    .select("id,user_id,expires_at,used_at")
    .eq("token_hash", tokenHash)
    .maybeSingle();

  if (lookupError) throw lookupError;
  if (
    !authorization ||
    authorization.user_id !== user.id ||
    authorization.used_at ||
    new Date(authorization.expires_at).getTime() <= Date.now()
  ) {
    throw new Error("The recovery link is invalid, expired, or already used.");
  }

  const { data: envelopeRow, error: envelopeError } = await admin
    .from("key_envelopes")
    .select("encrypted_key")
    .eq("user_id", user.id)
    .eq("envelope_type", "recovery")
    .eq("key_version", 1)
    .maybeSingle();

  if (envelopeError) {
    console.error("Recovery envelope database lookup failed:", {
      code: envelopeError.code,
      message: envelopeError.message,
      details: envelopeError.details,
      hint: envelopeError.hint
    });
    throw new Error(`Recovery envelope database lookup failed (${envelopeError.code || "unknown"}).`);
  }

  if (!envelopeRow?.encrypted_key) {
    console.error("Recovery envelope lookup returned no usable row.");
    throw new Error("No matching recovery envelope was returned by the database.");
  }

  const envelope = typeof envelopeRow.encrypted_key === "string"
    ? JSON.parse(envelopeRow.encrypted_key)
    : envelopeRow.encrypted_key;

  if (
    envelope?.type !== "recovery-wrapped-dek" ||
    envelope?.algorithm !== "RSA-OAEP-SHA256" ||
    envelope?.keyId !== RECOVERY_KEY_ID ||
    envelope?.version !== 1 ||
    typeof envelope?.encryptedKey !== "string"
  ) {
    throw new Error("The stored recovery envelope is not supported.");
  }

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(RECOVERY_PRIVATE_KEY),
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["decrypt"]
  );

  const rawKey = new Uint8Array(await crypto.subtle.decrypt(
    { name: "RSA-OAEP" },
    privateKey,
    base64ToBytes(envelope.encryptedKey)
  ));

  if (rawKey.length !== 32) {
    rawKey.fill(0);
    throw new Error("Recovered encryption key has an invalid length.");
  }

  // Atomic single-use claim. Concurrent requests can only consume one row.
  const { data: consumed, error: consumeError } = await admin
    .from("recovery_authorizations")
    .update({ used_at: new Date().toISOString() })
    .eq("id", authorization.id)
    .eq("user_id", user.id)
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .select("id")
    .maybeSingle();

  if (consumeError || !consumed) {
    rawKey.fill(0);
    throw new Error("The recovery link was already used or has expired.");
  }

  const encoded = btoa(String.fromCharCode(...rawKey));
  rawKey.fill(0);
  return json(200, { ok: true, dataKey: encoded, keyVersion: 1 });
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
    const user = await getAuthenticatedUser(request);
    const body = await request.json();
    if (body?.action === "redeem_password") {
      return await redeemPasswordAuthorizedKey(request, user);
    }
    if (body?.action === "request") return await requestRecovery(user);
    if (body?.action === "cancel" && typeof body.token === "string") {
      return await cancelRecovery(user, body.token);
    }
    if (body?.action === "redeem" && typeof body.token === "string") {
      return await redeemRecovery(user, body.token);
    }
    return json(400, { error: "Invalid recovery request." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Recovery request failed.";
    const status = /session|verified|recent cloud-password authentication/i.test(message) ? 401 : 400;
    return json(status, { error: message });
  }
});
