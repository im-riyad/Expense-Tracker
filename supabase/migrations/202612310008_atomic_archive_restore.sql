-- Atomic restoration of a committed monthly archive.
-- The client decrypts and validates the archive with the account DEK, then
-- submits the original encrypted transaction rows. This function verifies
-- their exact identity/revision set against server-retained retirement refs.

CREATE OR REPLACE FUNCTION public.restore_month_archive(
  p_archive_id uuid,
  p_records jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_manifest public.archive_manifests%ROWTYPE;
  v_expected_count integer;
  v_input_count integer;
  v_retired_count integer;
  v_inserted_count integer;
  v_period date;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_records) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Restore records must be a JSON array' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_manifest
    FROM public.archive_manifests
    WHERE id = p_archive_id
    FOR UPDATE;

  IF NOT FOUND OR v_manifest.status <> 'committed' THEN
    RAISE EXCEPTION 'Only a committed archive can be restored' USING ERRCODE = '55000';
  END IF;

  v_period := v_manifest.period;
  v_expected_count := v_manifest.record_count;
  v_input_count := jsonb_array_length(p_records);

  IF v_input_count <> v_expected_count THEN
    RAISE EXCEPTION 'Restore record count does not match the archive manifest'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_manifest.user_id::text || ':' || v_period::text, 0
  ));

  SELECT count(*) INTO v_retired_count
    FROM public.archive_retired_records
    WHERE user_id = v_manifest.user_id
      AND archive_id = v_manifest.id
      AND transaction_month = v_period;

  IF v_retired_count <> v_expected_count THEN
    RAISE EXCEPTION 'Archive retirement references are incomplete'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_records) AS r(
      record_id uuid,
      ciphertext text,
      nonce text,
      format_version integer,
      revision integer,
      created_at timestamptz,
      updated_at timestamptz,
      deleted_at timestamptz,
      server_revision bigint,
      server_updated_at timestamptz,
      transaction_month date
    )
    LEFT JOIN public.archive_retired_records ar
      ON ar.user_id = v_manifest.user_id
     AND ar.record_id = r.record_id
     AND ar.archive_id = v_manifest.id
    WHERE r.record_id IS NULL
       OR r.ciphertext IS NULL OR length(r.ciphertext) = 0
       OR r.nonce IS NULL OR length(r.nonce) = 0
       OR r.format_version IS DISTINCT FROM 1
       OR r.revision IS NULL OR r.revision < 1
       OR r.server_revision IS NULL OR r.server_revision < 1
       OR r.transaction_month IS DISTINCT FROM v_period
       OR ar.record_id IS NULL
       OR ar.source_revision IS DISTINCT FROM r.revision
       OR ar.source_server_revision IS DISTINCT FROM r.server_revision
       OR ar.source_deleted_at IS DISTINCT FROM r.deleted_at
       OR ar.source_format_version IS DISTINCT FROM r.format_version
       OR ar.source_created_at IS DISTINCT FROM r.created_at
       OR ar.source_updated_at IS DISTINCT FROM r.updated_at
       OR ar.source_server_updated_at IS DISTINCT FROM r.server_updated_at
       OR ar.source_ciphertext_sha256 IS DISTINCT FROM encode(extensions.digest(
         convert_to(jsonb_build_array(r.ciphertext, r.nonce, r.format_version)::text, 'UTF8'),
         'sha256'
       ), 'hex')
  ) THEN
    RAISE EXCEPTION 'Restore payload does not match the original archived record set'
      USING ERRCODE = '40001';
  END IF;

  IF (
    SELECT count(DISTINCT record_id)
    FROM jsonb_to_recordset(p_records) AS r(record_id uuid)
  ) <> v_expected_count THEN
    RAISE EXCEPTION 'Restore payload contains duplicate or missing record IDs'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.encrypted_records
    WHERE user_id = v_manifest.user_id
      AND transaction_month = v_period
  ) THEN
    RAISE EXCEPTION 'Active records already exist for this month; restore refused'
      USING ERRCODE = '40001';
  END IF;

  -- Release the committed-month write guard within this transaction. If any
  -- following operation fails, PostgreSQL rolls this state change back too.
  UPDATE public.archive_manifests
    SET status = 'restored',
        restored_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE id = v_manifest.id AND status = 'committed';

  INSERT INTO public.encrypted_records (
    user_id, record_id, ciphertext, nonce, format_version, revision,
    created_at, updated_at, deleted_at, transaction_month,
    server_revision, server_updated_at
  )
  SELECT
    v_manifest.user_id, r.record_id, r.ciphertext, r.nonce, r.format_version,
    r.revision, COALESCE(r.created_at, clock_timestamp()),
    COALESCE(r.updated_at, r.created_at, clock_timestamp()),
    r.deleted_at, r.transaction_month, r.server_revision,
    COALESCE(r.server_updated_at, clock_timestamp())
  FROM jsonb_to_recordset(p_records) AS r(
    record_id uuid,
    ciphertext text,
    nonce text,
    format_version integer,
    revision integer,
    created_at timestamptz,
    updated_at timestamptz,
    deleted_at timestamptz,
    server_revision bigint,
    server_updated_at timestamptz,
    transaction_month date
  );

  GET DIAGNOSTICS v_inserted_count = ROW_COUNT;
  IF v_inserted_count <> v_expected_count THEN
    RAISE EXCEPTION 'Unexpected restored record count' USING ERRCODE = '40001';
  END IF;

  DELETE FROM public.archive_retired_records
    WHERE user_id = v_manifest.user_id
      AND archive_id = v_manifest.id;

  RETURN jsonb_build_object(
    'archive_id', v_manifest.id,
    'period', v_period,
    'restored_records', v_inserted_count,
    'status', 'restored'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_month_archive(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_month_archive(uuid, jsonb)
  TO service_role;
