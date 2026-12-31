-- ExpenseTracker server-verifiable transaction month index and sync v3.
-- The month is minimal routing metadata derived from the authenticated encrypted
-- transaction payload by the client. It allows the server to enumerate a month
-- without exposing amounts, notes, categories, people, or transaction contents.

ALTER TABLE public.encrypted_records
  ADD COLUMN IF NOT EXISTS transaction_month date;

ALTER TABLE public.encrypted_records
  DROP CONSTRAINT IF EXISTS encrypted_records_transaction_month_first_day_check;
ALTER TABLE public.encrypted_records
  ADD CONSTRAINT encrypted_records_transaction_month_first_day_check
  CHECK (transaction_month IS NULL OR transaction_month = date_trunc('month', transaction_month)::date);

CREATE INDEX IF NOT EXISTS encrypted_records_user_month_record_idx
  ON public.encrypted_records (user_id, transaction_month, record_id)
  WHERE transaction_month IS NOT NULL;

CREATE OR REPLACE FUNCTION public.sync_encrypted_records_v3(p_records jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_record record;
  v_current_revision bigint;
  v_inserted integer;
  v_result jsonb := '[]'::jsonb;
  v_status text;
  v_server_updated_at timestamptz;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_records) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_records must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  FOR v_record IN
    SELECT *
    FROM jsonb_to_recordset(p_records) AS x(
      user_id uuid,
      record_id uuid,
      ciphertext text,
      nonce text,
      format_version integer,
      revision integer,
      deleted_at timestamptz,
      expected_server_revision bigint,
      transaction_month date
    )
  LOOP
    IF v_record.user_id IS DISTINCT FROM v_user_id THEN
      RAISE EXCEPTION 'Record does not belong to the authenticated user'
        USING ERRCODE = '42501';
    END IF;

    IF v_record.record_id IS NULL
      OR v_record.ciphertext IS NULL
      OR length(v_record.ciphertext) = 0
      OR v_record.nonce IS NULL
      OR length(v_record.nonce) = 0
      OR v_record.format_version IS DISTINCT FROM 1
      OR v_record.revision IS NULL
      OR v_record.revision < 1
      OR v_record.expected_server_revision IS NULL
      OR v_record.expected_server_revision < 0
      OR v_record.transaction_month IS NULL
      OR v_record.transaction_month <> date_trunc('month', v_record.transaction_month)::date
    THEN
      RAISE EXCEPTION 'Invalid encrypted transaction record'
        USING ERRCODE = '22023';
    END IF;

    SELECT server_revision, server_updated_at
      INTO v_current_revision, v_server_updated_at
      FROM public.encrypted_records
      WHERE user_id = v_user_id
        AND record_id = v_record.record_id
      FOR UPDATE;

    IF NOT FOUND THEN
      IF v_record.expected_server_revision <> 0 THEN
        RAISE EXCEPTION 'Transaction sync conflict: cloud record was changed or removed'
          USING ERRCODE = '40001';
      END IF;

      INSERT INTO public.encrypted_records (
        user_id,
        record_id,
        ciphertext,
        nonce,
        format_version,
        revision,
        created_at,
        updated_at,
        deleted_at,
        transaction_month,
        server_revision,
        server_updated_at
      )
      VALUES (
        v_user_id,
        v_record.record_id,
        v_record.ciphertext,
        v_record.nonce,
        v_record.format_version,
        v_record.revision,
        clock_timestamp(),
        clock_timestamp(),
        v_record.deleted_at,
        v_record.transaction_month,
        1,
        clock_timestamp()
      )
      ON CONFLICT (user_id, record_id) DO NOTHING;

      GET DIAGNOSTICS v_inserted = ROW_COUNT;

      IF v_inserted = 0 THEN
        RAISE EXCEPTION 'Transaction sync conflict: another device created this record'
          USING ERRCODE = '40001';
      END IF;

      v_current_revision := 1;
      SELECT server_updated_at
        INTO v_server_updated_at
        FROM public.encrypted_records
        WHERE user_id = v_user_id
          AND record_id = v_record.record_id;

      v_status := 'inserted';
    ELSE
      IF v_record.expected_server_revision <> v_current_revision THEN
        RAISE EXCEPTION 'Transaction sync conflict: this record changed on another device'
          USING ERRCODE = '40001';
      END IF;

      -- A caller cannot relabel an unchanged ciphertext to a different month.
      -- A real transaction-date edit changes the authenticated ciphertext and
      -- is therefore allowed to submit its newly derived month.
      IF EXISTS (
        SELECT 1
        FROM public.encrypted_records
        WHERE user_id = v_user_id
          AND record_id = v_record.record_id
          AND ciphertext = v_record.ciphertext
          AND nonce = v_record.nonce
          AND format_version = v_record.format_version
          AND revision = v_record.revision
          AND deleted_at IS NOT DISTINCT FROM v_record.deleted_at
          AND transaction_month IS NOT NULL
          AND transaction_month IS DISTINCT FROM v_record.transaction_month
      ) THEN
        RAISE EXCEPTION 'Transaction month index cannot be changed without a transaction update'
          USING ERRCODE = '22023';
      END IF;

      -- An unchanged snapshot is acknowledged without creating a new version.
      IF EXISTS (
        SELECT 1
        FROM public.encrypted_records
        WHERE user_id = v_user_id
          AND record_id = v_record.record_id
          AND ciphertext = v_record.ciphertext
          AND nonce = v_record.nonce
          AND format_version = v_record.format_version
          AND revision = v_record.revision
          AND deleted_at IS NOT DISTINCT FROM v_record.deleted_at
          AND (transaction_month IS NULL OR transaction_month = v_record.transaction_month)
      ) THEN
        UPDATE public.encrypted_records
        SET transaction_month = COALESCE(transaction_month, v_record.transaction_month)
        WHERE user_id = v_user_id AND record_id = v_record.record_id;
        v_status := 'unchanged';
        SELECT server_updated_at
          INTO v_server_updated_at
          FROM public.encrypted_records
          WHERE user_id = v_user_id
            AND record_id = v_record.record_id;
      ELSE
        UPDATE public.encrypted_records
        SET ciphertext = v_record.ciphertext,
            nonce = v_record.nonce,
            format_version = v_record.format_version,
            revision = v_record.revision,
            updated_at = clock_timestamp(),
            deleted_at = v_record.deleted_at,
            transaction_month = v_record.transaction_month,
            server_revision = v_current_revision + 1,
            server_updated_at = clock_timestamp()
        WHERE user_id = v_user_id
          AND record_id = v_record.record_id
        RETURNING server_revision, server_updated_at
          INTO v_current_revision, v_server_updated_at;

        v_status := 'updated';
      END IF;
    END IF;

    v_result := v_result || jsonb_build_array(
      jsonb_build_object(
        'record_id', v_record.record_id,
        'server_revision', v_current_revision,
        'server_updated_at', v_server_updated_at,
        'status', v_status
      )
    );
  END LOOP;

  RETURN v_result;
END;
$$;



-- Cached clients using v2 cannot write rows without the month index. They must
-- update before normal synchronization can continue; no data is deleted here.
-- Keep v2 available for older clients during migration. Any rows they write
-- remain unindexed and block archival until a current client backfills them.
REVOKE ALL ON FUNCTION public.sync_encrypted_records_v3(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_encrypted_records_v3(jsonb) TO authenticated;

COMMENT ON COLUMN public.encrypted_records.transaction_month IS
  'Client-derived first day of the transaction calendar month; used only for archive partition completeness and sync routing.';
