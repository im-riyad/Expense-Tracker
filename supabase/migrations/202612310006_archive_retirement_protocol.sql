-- ExpenseTracker archive retirement protocol.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- Establishes durable lightweight references before any ciphertext can be retired.
-- This migration does not retire existing transaction payloads.

CREATE TABLE IF NOT EXISTS public.archive_retired_records (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  record_id uuid NOT NULL,
  archive_id uuid NOT NULL REFERENCES public.archive_manifests(id) ON DELETE CASCADE,
  transaction_month date NOT NULL
    CHECK (transaction_month = date_trunc('month', transaction_month)::date),
  source_revision integer NOT NULL CHECK (source_revision >= 1),
  source_server_revision bigint NOT NULL CHECK (source_server_revision >= 1),
  source_deleted_at timestamptz,
  source_format_version integer NOT NULL CHECK (source_format_version = 1),
  source_created_at timestamptz NOT NULL,
  source_updated_at timestamptz NOT NULL,
  source_server_updated_at timestamptz NOT NULL,
  source_ciphertext_sha256 text NOT NULL CHECK (source_ciphertext_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (user_id, record_id)
);

CREATE INDEX IF NOT EXISTS archive_retired_records_user_month_idx
  ON public.archive_retired_records (user_id, transaction_month, record_id);

CREATE INDEX IF NOT EXISTS archive_retired_records_archive_idx
  ON public.archive_retired_records (archive_id);

ALTER TABLE public.archive_retired_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.archive_retired_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.archive_retired_records TO authenticated;
GRANT ALL ON public.archive_retired_records TO service_role;

DROP POLICY IF EXISTS archive_retired_records_owner_select
  ON public.archive_retired_records;
CREATE POLICY archive_retired_records_owner_select
  ON public.archive_retired_records
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

COMMENT ON TABLE public.archive_retired_records IS
  'Lightweight synchronization tombstones for transaction ciphertext safely retired into a verified immutable monthly archive. Contains no financial payload.';

CREATE OR REPLACE FUNCTION public.commit_month_archive(p_archive_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_manifest public.archive_manifests%ROWTYPE;
  v_expected_count integer;
  v_indexed_count integer;
  v_unindexed_count integer;
  v_inserted_count integer;
  v_deleted_count integer;
  v_period date;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required'
      USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_manifest
    FROM public.archive_manifests
    WHERE id = p_archive_id
    FOR UPDATE;

  IF NOT FOUND OR v_manifest.status <> 'verified' THEN
    RAISE EXCEPTION 'Archive is not in verified state'
      USING ERRCODE = '55000';
  END IF;

  IF v_manifest.object_path IS NULL OR v_manifest.object_bytes IS NULL
    OR v_manifest.object_bytes < 1 OR v_manifest.sha256 IS NULL
    OR v_manifest.verified_at IS NULL OR v_manifest.source_snapshot IS NULL
    OR jsonb_typeof(v_manifest.source_snapshot) <> 'array'
  THEN
    RAISE EXCEPTION 'Verified archive metadata is incomplete'
      USING ERRCODE = '22023';
  END IF;

  v_period := v_manifest.period;
  v_expected_count := jsonb_array_length(v_manifest.source_snapshot);

  IF v_expected_count <> v_manifest.record_count THEN
    RAISE EXCEPTION 'Archive source snapshot count mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize commits for the same account/month.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_manifest.user_id::text || ':' || v_period::text, 0
  ));

  -- Lock every active source row and require exact ID/revision parity.
  PERFORM er.record_id
    FROM public.encrypted_records er
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
    ORDER BY er.record_id
    FOR UPDATE;

  SELECT count(*) INTO v_indexed_count
    FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month = v_period;

  SELECT count(*) INTO v_unindexed_count
    FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month IS NULL;

  IF v_unindexed_count <> 0 OR v_indexed_count <> v_expected_count THEN
    RAISE EXCEPTION 'Month index is incomplete or source set changed'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_manifest.source_snapshot)
      AS s(id uuid, revision integer, "serverRevision" bigint)
    LEFT JOIN public.encrypted_records er
      ON er.user_id = v_manifest.user_id
     AND er.record_id = s.id
    WHERE er.record_id IS NULL
       OR er.transaction_month IS DISTINCT FROM v_period
       OR er.revision IS DISTINCT FROM s.revision
       OR er.server_revision IS DISTINCT FROM s."serverRevision"
  ) THEN
    RAISE EXCEPTION 'Archive source revisions changed; retirement refused'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.encrypted_records er
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_to_recordset(v_manifest.source_snapshot)
          AS s(id uuid, revision integer, "serverRevision" bigint)
        WHERE s.id = er.record_id
      )
  ) THEN
    RAISE EXCEPTION 'Archive source snapshot omitted an indexed record'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO public.archive_retired_records (
    user_id, record_id, archive_id, transaction_month,
    source_revision, source_server_revision, source_deleted_at,
    source_format_version, source_created_at, source_updated_at,
    source_server_updated_at, source_ciphertext_sha256
  )
  SELECT
    er.user_id, er.record_id, v_manifest.id, er.transaction_month,
    er.revision, er.server_revision, er.deleted_at,
    er.format_version, er.created_at, er.updated_at, er.server_updated_at,
    encode(extensions.digest(
      convert_to(jsonb_build_array(er.ciphertext, er.nonce, er.format_version)::text, 'UTF8'),
      'sha256'
    ), 'hex')
  FROM public.encrypted_records er
  WHERE er.user_id = v_manifest.user_id
    AND er.transaction_month = v_period
  ON CONFLICT (user_id, record_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted_count = ROW_COUNT;

  -- Idempotent retry is accepted only if every tombstone already points to
  -- this exact archive and preserves the original source revisions.
  IF v_inserted_count <> 0 AND v_inserted_count <> v_expected_count THEN
    RAISE EXCEPTION 'Retirement tombstone set is incomplete'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.encrypted_records er
    LEFT JOIN public.archive_retired_records ar
      ON ar.user_id = er.user_id AND ar.record_id = er.record_id
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
      AND (
        ar.record_id IS NULL OR ar.archive_id <> v_manifest.id
        OR ar.source_revision <> er.revision
        OR ar.source_server_revision <> er.server_revision
        OR ar.source_deleted_at IS DISTINCT FROM er.deleted_at
        OR ar.source_format_version IS DISTINCT FROM er.format_version
        OR ar.source_created_at IS DISTINCT FROM er.created_at
        OR ar.source_updated_at IS DISTINCT FROM er.updated_at
        OR ar.source_server_updated_at IS DISTINCT FROM er.server_updated_at
        OR ar.source_ciphertext_sha256 IS DISTINCT FROM encode(extensions.digest(
          convert_to(jsonb_build_array(er.ciphertext, er.nonce, er.format_version)::text, 'UTF8'),
          'sha256'
        ), 'hex')
      )
  ) THEN
    RAISE EXCEPTION 'Retirement references do not match source records'
      USING ERRCODE = '40001';
  END IF;

  DELETE FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month = v_period;
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  IF v_deleted_count <> v_expected_count THEN
    RAISE EXCEPTION 'Unexpected source retirement count'
      USING ERRCODE = '40001';
  END IF;

  UPDATE public.archive_manifests
    SET status = 'committed',
        committed_at = clock_timestamp(),
        updated_at = clock_timestamp(),
        last_error_code = NULL
    WHERE id = v_manifest.id
      AND user_id = v_manifest.user_id
      AND status = 'verified';

  RETURN jsonb_build_object(
    'archive_id', v_manifest.id,
    'period', v_period,
    'retired_records', v_deleted_count,
    'status', 'committed'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.commit_month_archive(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_month_archive(uuid) TO service_role;

-- Serialize every client sync write against archive commitment. The same
-- advisory lock is acquired by commit_month_archive, closing the race where
-- a concurrent backdated insert could otherwise arrive during retirement.
CREATE OR REPLACE FUNCTION public.guard_archived_month_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.transaction_month IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(
        OLD.user_id::text || ':' || OLD.transaction_month::text, 0
      ));
      IF EXISTS (
        SELECT 1 FROM public.archive_manifests am
        WHERE am.user_id = OLD.user_id
          AND am.period = OLD.transaction_month
          AND am.status = 'committed'
      ) THEN
        RAISE EXCEPTION 'This archived transaction must be restored before deletion'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  -- Reject legacy v2 writes that omit the month index. The current client
  -- uses v3 and must supply a client-validated month for every new snapshot.
  IF NEW.transaction_month IS NULL THEN
    RAISE EXCEPTION 'A current ExpenseTracker client is required for synchronization'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.transaction_month IS NOT NULL
       AND OLD.transaction_month IS DISTINCT FROM NEW.transaction_month THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(
        OLD.user_id::text || ':' || OLD.transaction_month::text, 0
      ));
      IF EXISTS (
        SELECT 1 FROM public.archive_manifests am
        WHERE am.user_id = OLD.user_id
          AND am.period = OLD.transaction_month
          AND am.status = 'committed'
      ) THEN
        RAISE EXCEPTION 'The source archived month must be restored before moving this transaction'
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  v_month := NEW.transaction_month;
  IF v_month IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      NEW.user_id::text || ':' || v_month::text, 0
    ));

    IF EXISTS (
      SELECT 1 FROM public.archive_manifests am
      WHERE am.user_id = NEW.user_id
        AND am.period = v_month
        AND am.status = 'committed'
    ) THEN
      RAISE EXCEPTION 'This month is archived and must be restored before synchronization'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS encrypted_records_archive_month_guard
  ON public.encrypted_records;
CREATE TRIGGER encrypted_records_archive_month_guard
  BEFORE INSERT OR UPDATE OF transaction_month, ciphertext, nonce, revision, deleted_at
  ON public.encrypted_records
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_archived_month_sync();

DROP TRIGGER IF EXISTS encrypted_records_archive_delete_guard
  ON public.encrypted_records;
CREATE TRIGGER encrypted_records_archive_delete_guard
  BEFORE DELETE ON public.encrypted_records
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_archived_month_sync();

REVOKE ALL ON FUNCTION public.guard_archived_month_sync() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_archived_month_sync() TO service_role;

-- v2 does not carry transaction_month and therefore cannot safely update an
-- encrypted date without updating its partition index. Current clients use
-- v3; cached legacy clients must refresh before synchronization.
REVOKE ALL ON FUNCTION public.sync_encrypted_records_v2(jsonb)
  FROM PUBLIC, anon, authenticated;
),
  archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, record_id)
);

CREATE INDEX IF NOT EXISTS archive_retired_records_user_month_idx
  ON public.archive_retired_records (user_id, transaction_month, record_id);

CREATE INDEX IF NOT EXISTS archive_retired_records_archive_idx
  ON public.archive_retired_records (archive_id);

ALTER TABLE public.archive_retired_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.archive_retired_records FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.archive_retired_records TO authenticated;
GRANT ALL ON public.archive_retired_records TO service_role;

DROP POLICY IF EXISTS archive_retired_records_owner_select
  ON public.archive_retired_records;
CREATE POLICY archive_retired_records_owner_select
  ON public.archive_retired_records
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

COMMENT ON TABLE public.archive_retired_records IS
  'Lightweight synchronization tombstones for transaction ciphertext safely retired into a verified immutable monthly archive. Contains no financial payload.';

CREATE OR REPLACE FUNCTION public.commit_month_archive(p_archive_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_manifest public.archive_manifests%ROWTYPE;
  v_expected_count integer;
  v_indexed_count integer;
  v_unindexed_count integer;
  v_inserted_count integer;
  v_deleted_count integer;
  v_period date;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required'
      USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_manifest
    FROM public.archive_manifests
    WHERE id = p_archive_id
    FOR UPDATE;

  IF NOT FOUND OR v_manifest.status <> 'verified' THEN
    RAISE EXCEPTION 'Archive is not in verified state'
      USING ERRCODE = '55000';
  END IF;

  IF v_manifest.object_path IS NULL OR v_manifest.object_bytes IS NULL
    OR v_manifest.object_bytes < 1 OR v_manifest.sha256 IS NULL
    OR v_manifest.verified_at IS NULL OR v_manifest.source_snapshot IS NULL
    OR jsonb_typeof(v_manifest.source_snapshot) <> 'array'
  THEN
    RAISE EXCEPTION 'Verified archive metadata is incomplete'
      USING ERRCODE = '22023';
  END IF;

  v_period := v_manifest.period;
  v_expected_count := jsonb_array_length(v_manifest.source_snapshot);

  IF v_expected_count <> v_manifest.record_count THEN
    RAISE EXCEPTION 'Archive source snapshot count mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize commits for the same account/month.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_manifest.user_id::text || ':' || v_period::text, 0
  ));

  -- Lock every active source row and require exact ID/revision parity.
  PERFORM er.record_id
    FROM public.encrypted_records er
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
    ORDER BY er.record_id
    FOR UPDATE;

  SELECT count(*) INTO v_indexed_count
    FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month = v_period;

  SELECT count(*) INTO v_unindexed_count
    FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month IS NULL;

  IF v_unindexed_count <> 0 OR v_indexed_count <> v_expected_count THEN
    RAISE EXCEPTION 'Month index is incomplete or source set changed'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_manifest.source_snapshot)
      AS s(id uuid, revision integer, "serverRevision" bigint)
    LEFT JOIN public.encrypted_records er
      ON er.user_id = v_manifest.user_id
     AND er.record_id = s.id
    WHERE er.record_id IS NULL
       OR er.transaction_month IS DISTINCT FROM v_period
       OR er.revision IS DISTINCT FROM s.revision
       OR er.server_revision IS DISTINCT FROM s."serverRevision"
  ) THEN
    RAISE EXCEPTION 'Archive source revisions changed; retirement refused'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.encrypted_records er
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_to_recordset(v_manifest.source_snapshot)
          AS s(id uuid, revision integer, "serverRevision" bigint)
        WHERE s.id = er.record_id
      )
  ) THEN
    RAISE EXCEPTION 'Archive source snapshot omitted an indexed record'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO public.archive_retired_records (
    user_id, record_id, archive_id, transaction_month,
    source_revision, source_server_revision, source_deleted_at
  )
  SELECT
    er.user_id, er.record_id, v_manifest.id, er.transaction_month,
    er.revision, er.server_revision, er.deleted_at
  FROM public.encrypted_records er
  WHERE er.user_id = v_manifest.user_id
    AND er.transaction_month = v_period
  ON CONFLICT (user_id, record_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted_count = ROW_COUNT;

  -- Idempotent retry is accepted only if every tombstone already points to
  -- this exact archive and preserves the original source revisions.
  IF v_inserted_count <> 0 AND v_inserted_count <> v_expected_count THEN
    RAISE EXCEPTION 'Retirement tombstone set is incomplete'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.encrypted_records er
    LEFT JOIN public.archive_retired_records ar
      ON ar.user_id = er.user_id AND ar.record_id = er.record_id
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
      AND (
        ar.record_id IS NULL OR ar.archive_id <> v_manifest.id
        OR ar.source_revision <> er.revision
        OR ar.source_server_revision <> er.server_revision
      )
  ) THEN
    RAISE EXCEPTION 'Retirement references do not match source records'
      USING ERRCODE = '40001';
  END IF;

  DELETE FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month = v_period;
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  IF v_deleted_count <> v_expected_count THEN
    RAISE EXCEPTION 'Unexpected source retirement count'
      USING ERRCODE = '40001';
  END IF;

  UPDATE public.archive_manifests
    SET status = 'committed',
        committed_at = clock_timestamp(),
        updated_at = clock_timestamp(),
        last_error_code = NULL
    WHERE id = v_manifest.id
      AND user_id = v_manifest.user_id
      AND status = 'verified';

  RETURN jsonb_build_object(
    'archive_id', v_manifest.id,
    'period', v_period,
    'retired_records', v_deleted_count,
    'status', 'committed'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.commit_month_archive(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_month_archive(uuid) TO service_role;

-- Serialize every client sync write against archive commitment. The same
-- advisory lock is acquired by commit_month_archive, closing the race where
-- a concurrent backdated insert could otherwise arrive during retirement.
CREATE OR REPLACE FUNCTION public.guard_archived_month_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month date;
BEGIN
  -- Reject legacy v2 writes that omit the month index. The current client
  -- uses v3 and must supply a client-validated month for every new snapshot.
  IF NEW.transaction_month IS NULL THEN
    RAISE EXCEPTION 'A current ExpenseTracker client is required for synchronization'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.transaction_month IS NOT NULL
       AND OLD.transaction_month IS DISTINCT FROM NEW.transaction_month THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(
        OLD.user_id::text || ':' || OLD.transaction_month::text, 0
      ));
    END IF;
  END IF;

  v_month := NEW.transaction_month;
  IF v_month IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      NEW.user_id::text || ':' || v_month::text, 0
    ));

    IF EXISTS (
      SELECT 1 FROM public.archive_manifests am
      WHERE am.user_id = NEW.user_id
        AND am.period = v_month
        AND am.status = 'committed'
    ) THEN
      RAISE EXCEPTION 'This month is archived and must be restored before synchronization'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS encrypted_records_archive_month_guard
  ON public.encrypted_records;
CREATE TRIGGER encrypted_records_archive_month_guard
  BEFORE INSERT OR UPDATE OF transaction_month, ciphertext, nonce, revision, deleted_at
  ON public.encrypted_records
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_archived_month_sync();

REVOKE ALL ON FUNCTION public.guard_archived_month_sync() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_archived_month_sync() TO service_role;

-- v2 does not carry transaction_month and therefore cannot safely update an
-- encrypted date without updating its partition index. Current clients use
-- v3; cached legacy clients must refresh before synchronization.
REVOKE ALL ON FUNCTION public.sync_encrypted_records_v2(jsonb)
  FROM PUBLIC, anon, authenticated;
