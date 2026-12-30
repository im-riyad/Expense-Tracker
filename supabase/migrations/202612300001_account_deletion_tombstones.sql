-- Durable account-deletion tombstones let other devices erase their
-- local encrypted copies the next time they reconnect.
-- Intentionally no foreign key to auth.users: the marker must survive deletion.

CREATE TABLE IF NOT EXISTS public.account_deletion_tombstones (
  user_id uuid PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz
);

ALTER TABLE public.account_deletion_tombstones ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.account_deletion_tombstones
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.account_deletion_tombstones TO service_role;
