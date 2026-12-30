import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const DEVELOPER_USER_ID = Deno.env.get("DEVELOPER_USER_ID") || "";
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
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

async function authenticate(request: Request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;

  const { data, error } = await admin.auth.getUser(match[1]);
  if (error || !data.user || !data.user.email_confirmed_at) return null;
  return data.user;
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("Origin");
  if (origin && origin !== APP_ORIGIN && origin !== "http://localhost:5500") {
    return json(403, { ok: false, error: "Origin not allowed." });
  }

  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }
  if (!DEVELOPER_USER_ID) {
    return json(503, { ok: false, error: "Developer authorization is not configured." });
  }

  try {
    const user = await authenticate(request);
    if (!user) return json(401, { ok: false, error: "A verified sign-in is required." });

    const body = await request.json().catch(() => ({}));
    if (body?.action !== "check") {
      return json(400, { ok: false, error: "Unsupported developer request." });
    }

    return json(200, {
      ok: true,
      isDeveloper: user.id === DEVELOPER_USER_ID
    });
  } catch {
    return json(400, { ok: false, error: "Developer authorization check failed." });
  }
});
