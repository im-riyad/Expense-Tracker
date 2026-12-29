-- ExpenseTracker email-authorized encryption recovery
-- Run once in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS public.recovery_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recovery_authorizations_user_created_idx
  ON public.recovery_authorizations (user_id, created_at DESC);

ALTER TABLE public.recovery_authorizations ENABLE ROW LEVEL SECURITY;

-- No client policies are created. Access is restricted to the Edge Function
-- using the service-role key, which bypasses RLS.
REVOKE ALL ON TABLE public.recovery_authorizations FROM anon, authenticated, PUBLIC;
GRANT ALL ON TABLE public.recovery_authorizations TO service_role;
