-- ExpenseTracker Cloud Archive Manager foundation.
-- Creates only archive metadata and a private Storage bucket.
-- This migration does not modify encrypted_records or existing financial data.

CREATE TABLE IF NOT EXISTS public.archive_manifests (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  period date NOT NULL,
  status text NOT NULL DEFAULT 'preparing'
    CHECK (status IN ('preparing', 'uploaded', 'verified', 'committed', 'failed', 'abandoned')),

  container_version integer NOT NULL DEFAULT 1 CHECK (container_version > 0),
  payload_schema_version integer NOT NULL DEFAULT 1 CHECK (payload_schema_version > 0),
  aad_version integer NOT NULL DEFAULT 1 CHECK (aad_version > 0),
  compression text NOT NULL DEFAULT 'gzip' CHECK (compression = 'gzip'),
  encryption_algorithm text NOT NULL DEFAULT 'AES-256-GCM'
    CHECK (encryption_algorithm = 'AES-256-GCM'),

  object_path text,
  record_count integer CHECK (record_count IS NULL OR record_count >= 0),
  expense_count integer CHECK (expense_count IS NULL OR expense_count >= 0),
  income_count integer CHECK (income_count IS NULL OR income_count >= 0),
  debt_count integer CHECK (debt_count IS NULL OR debt_count >= 0),
  tombstone_count integer CHECK (tombstone_count IS NULL OR tombstone_count >= 0),

  plaintext_bytes bigint CHECK (plaintext_bytes IS NULL OR plaintext_bytes >= 0),
  compressed_bytes bigint CHECK (compressed_bytes IS NULL OR compressed_bytes >= 0),
  object_bytes bigint CHECK (object_bytes IS NULL OR object_bytes >= 0),
  sha256 text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  snapshot_digest text CHECK (snapshot_digest IS NULL OR snapshot_digest ~ '^[0-9a-f]{64}$'),

  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  uploaded_at timestamptz,
  verified_at timestamptz,
  committed_at timestamptz,
  last_error_code text CHECK (
    last_error_code IS NULL OR
    (length(last_error_code) BETWEEN 1 AND 80 AND last_error_code ~ '^[a-z0-9_:-]+$')
  ),

  CONSTRAINT archive_manifests_month_start
    CHECK (EXTRACT(DAY FROM period) = 1),
  CONSTRAINT archive_manifests_object_owner_path
    CHECK (object_path IS NULL OR split_part(object_path, '/', 1) = user_id::text),
  CONSTRAINT archive_manifests_counts_consistent
    CHECK (
      record_count IS NULL OR
      (expense_count IS NOT NULL AND income_count IS NOT NULL AND debt_count IS NOT NULL
       AND record_count = expense_count + income_count + debt_count)
    ),
  CONSTRAINT archive_manifests_tombstones_valid
    CHECK (
      tombstone_count IS NULL OR record_count IS NULL OR tombstone_count <= record_count
    ),
  CONSTRAINT archive_manifests_uploaded_has_object
    CHECK (
      status NOT IN ('uploaded', 'verified', 'committed') OR
      (object_path IS NOT NULL AND object_bytes IS NOT NULL AND sha256 IS NOT NULL
       AND uploaded_at IS NOT NULL)
    ),
  CONSTRAINT archive_manifests_verified_has_timestamp
    CHECK (status NOT IN ('verified', 'committed') OR verified_at IS NOT NULL),
  CONSTRAINT archive_manifests_committed_has_timestamp
    CHECK (status <> 'committed' OR committed_at IS NOT NULL)
);

COMMENT ON TABLE public.archive_manifests IS
  'Owner-scoped metadata for immutable encrypted monthly archives. Contains no financial transaction content.';
COMMENT ON COLUMN public.archive_manifests.period IS
  'First day of the transaction-date calendar month represented by this archive.';
COMMENT ON COLUMN public.archive_manifests.snapshot_digest IS
  'SHA-256 digest of the canonical source record ID/revision snapshot; not a financial-data digest.';

CREATE INDEX IF NOT EXISTS archive_manifests_user_period_idx
  ON public.archive_manifests (user_id, period DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS archive_manifests_user_status_idx
  ON public.archive_manifests (user_id, status, updated_at DESC);

-- Failed/retried attempts may coexist, but only one archive may be committed
-- for an account and month at a time.
CREATE UNIQUE INDEX IF NOT EXISTS archive_manifests_one_committed_month_idx
  ON public.archive_manifests (user_id, period)
  WHERE status = 'committed';

ALTER TABLE public.archive_manifests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.archive_manifests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.archive_manifests TO authenticated;
GRANT ALL ON TABLE public.archive_manifests TO service_role;

DROP POLICY IF EXISTS archive_manifests_select_own
  ON public.archive_manifests;
CREATE POLICY archive_manifests_select_own
  ON public.archive_manifests
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

-- Clients can inspect only their own archive catalogue. All lifecycle writes
-- are reserved for trusted server-side code using the service role.

-- Create or enforce a private bucket. No public access is permitted.
INSERT INTO storage.buckets (id, name, public)
VALUES ('expense-archives', 'expense-archives', false)
ON CONFLICT (id) DO UPDATE
  SET name = EXCLUDED.name,
      public = false;

DROP POLICY IF EXISTS expense_archives_select_own
  ON storage.objects;
CREATE POLICY expense_archives_select_own
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'expense-archives'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS expense_archives_insert_own
  ON storage.objects;
CREATE POLICY expense_archives_insert_own
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'expense-archives'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- Archive objects are immutable to ordinary clients. Updates and deletion are
-- intentionally reserved for trusted service-role cleanup/reconciliation.
