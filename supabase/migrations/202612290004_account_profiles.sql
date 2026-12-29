-- ExpenseTracker cloud account profile
-- Account name is account-level data; display name and PIN remain device-local.

CREATE TABLE IF NOT EXISTS public.account_profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  account_name text NOT NULL
    CHECK (char_length(btrim(account_name)) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.account_profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.account_profiles FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.account_profiles TO authenticated;

DROP POLICY IF EXISTS "Users can read their own account profile"
  ON public.account_profiles;
CREATE POLICY "Users can read their own account profile"
  ON public.account_profiles
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create their own account profile"
  ON public.account_profiles;
CREATE POLICY "Users can create their own account profile"
  ON public.account_profiles
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own account profile"
  ON public.account_profiles;
CREATE POLICY "Users can update their own account profile"
  ON public.account_profiles
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.set_account_profile_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at = clock_timestamp();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.set_account_profile_updated_at() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS account_profiles_set_updated_at
  ON public.account_profiles;
CREATE TRIGGER account_profiles_set_updated_at
  BEFORE UPDATE ON public.account_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.set_account_profile_updated_at();
