import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RECOVERY_PRIVATE_KEY = Deno.env.get("RECOVERY_PRIVATE_KEY")!;
const RECOVERY_KEY_ID = "expense-tracker-recovery-rsa3072-v1";
const APP_ORIGIN = "https://im-riyad.github.io";
const APP_URL = "https://im-riyad.github.io/ExpenseTracker/";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const RECOVERY_FROM_EMAIL = Deno.env.get("RECOVERY_FROM_EMAIL")!;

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
  const match = normalized.match(/-----BEGIN PRIVATE KEY-----([\\s\\S]+?)-----END PRIVATE KEY-----/);
  if (!match) throw new Error("Recovery private key must be an unencrypted PKCS#8 PEM.");
  return base64ToBytes(match[1].replace(/\\s/g, ""));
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
  const match = authorization.match(/^Bearer\\s+(.+)$/i);
  if (!match) throw new Error("A signed-in cloud session is required.");
  const { data, error } = await admin.auth.getUser(match[1]);
  if (error || !data.user) throw new Error("The cloud session is invalid or expired.");
  if (!data.user.email || !data.user.email_confirmed_at) {
    throw new Error("The account email must be verified before recovery.");
  }
  return data.user;
}

async function sendRecoveryEmail(email: string, token: string) {
  const link = new URL(APP_URL);
  link.searchParams.set("recovery_token", token);

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: RECOVERY_FROM_EMAIL,
      to: [email],
      subject: "ExpenseTracker encryption recovery",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#171717;line-height:1.6">
          <h2>Recover your ExpenseTracker account</h2>
          <p>A request was made to restore access to your encrypted financial records on a new device.</p>
          <p>This link expires in 10 minutes and can be used once.</p>
          <p><a href="${link.toString()}" style="display:inline-block;padding:12px 18px;background:#171717;color:#fff;text-decoration:none;border-radius:6px">Authorize encryption recovery</a></p>
          <p>If you did not request this, ignore this email. Your financial records have not been changed.</p>
        </div>
      `
    })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Recovery email delivery failed (${response.status}): ${detail.slice(0, 300)}`);
  }
}

async function requestRecovery(user: { id: string; email?: string }) {
  if (!user.email) throw new Error("The verified account email is unavailable.");

  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await admin
    .from("recovery_authorizations")
    .select("id", { count: "exact", head: true })
    .eq("user_id", user.id)
    .gte("created_at", since);

  if (countError) throw countError;
  if ((count || 0) >= 3) {
    throw new Error("Too many recovery emails were requested. Try again later.");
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

  try {
    await sendRecoveryEmail(user.email, token);
  } catch (error) {
    await admin.from("recovery_authorizations").delete().eq("token_hash", tokenHash);
    throw error;
  }

  return json(200, { ok: true, message: "Recovery authorization email sent." });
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
    .single();

  if (envelopeError || !envelopeRow?.encrypted_key) {
    throw new Error("The account recovery envelope could not be found.");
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
    if (body?.action === "request") return await requestRecovery(user);
    if (body?.action === "redeem" && typeof body.token === "string") {
      return await redeemRecovery(user, body.token);
    }
    return json(400, { error: "Invalid recovery request." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Recovery request failed.";
    const status = /session|verified/i.test(message) ? 401 : 400;
    return json(status, { error: message });
  }
});
