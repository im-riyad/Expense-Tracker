-- Correct archive commit lock ordering to match transaction sync.
-- Lock source rows before the month advisory lock, matching sync v3's
-- row-lock-then-trigger-advisory-lock sequence and preventing deadlocks.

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

  -- Defense in depth: the Edge Function also rejects current/future months,
  -- but the database must enforce the calendar boundary independently.
  IF v_period >= date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka')::date THEN
    RAISE EXCEPTION 'Only completed previous months can be retired'
      USING ERRCODE = '55000';
  END IF;

  v_expected_count := jsonb_array_length(v_manifest.source_snapshot);

  IF v_expected_count <> v_manifest.record_count THEN
    RAISE EXCEPTION 'Archive source snapshot count mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- Lock every active source row and require exact ID/revision parity.
  PERFORM er.record_id
    FROM public.encrypted_records er
    WHERE er.user_id = v_manifest.user_id
      AND er.transaction_month = v_period
    ORDER BY er.record_id
    FOR UPDATE;

  -- Match sync v3's row-then-month-lock order. This avoids a deadlock
  -- between a sync transaction holding a row lock and waiting for the month
  -- advisory lock while archive commitment holds that advisory lock and waits
  -- for the same row.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_manifest.user_id::text || ':' || v_period::text, 0
  ));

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

