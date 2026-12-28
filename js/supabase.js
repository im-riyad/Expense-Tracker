'use strict';

const SUPABASE_URL = 'https://ybaqmyftietojhyecdos.supabase.co';

const SUPABASE_PUBLISHABLE_KEY =
  'sb_publishable_W1vw2wMmuLlbe2AYJpBWKg_BbnSdNR2';

let client = null;

export function getSupabaseClient() {
  if (client) {
    return client;
  }

  const supabaseSDK = globalThis.supabase;

  if (!supabaseSDK || typeof supabaseSDK.createClient !== 'function') {
    throw new Error('Supabase SDK is not loaded.');
  }

  client = supabaseSDK.createClient(
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY,
    {
      auth: {
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
        flowType: 'pkce'
      }
    }
  );

  return client;
}

export function isSupabaseSDKLoaded() {
  return Boolean(
    globalThis.supabase &&
    typeof globalThis.supabase.createClient === 'function'
  );
}