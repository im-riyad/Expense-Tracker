-- ExpenseTracker recovery challenge rate limiting.
-- Run once in Supabase SQL Editor before deploying the updated Edge Function.

CREATE TABLE IF NOT EXISTS public.recovery_request_limits (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count >= 0),
  last_requested_at timestamptz NOT NULL
);

ALTER TABLE public.recovery_request_limits ENABLE ROW LEVEL SECURITY;

-- The table is server-only. The Edge Function accesses it through the
-- SECURITY DEFINER RPC below; clients receive no direct table privileges.
REVOKE ALL ON TABLE public.recovery_request_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.recovery_request_limits TO service_role;

CREATE OR REPLACE FUNCTION public.consume_recovery_request_slot(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_window_started_at timestamptz;
  v_request_count integer;
  v_last_requested_at timestamptz;
  v_retry_after integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'User ID is required'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.recovery_request_limits (
    user_id,
    window_started_at,
    request_count,
    last_requested_at
  )
  VALUES (p_user_id, v_now, 0, v_now)
  ON CONFLICT (user_id) DO NOTHING;

  -- Serialize concurrent requests for the same account.
  SELECT window_started_at, request_count, last_requested_at
    INTO v_window_started_at, v_request_count, v_last_requested_at
    FROM public.recovery_request_limits
    WHERE user_id = p_user_id
    FOR UPDATE;

  IF v_now < v_last_requested_at + interval '60 seconds' THEN
    v_retry_after := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (v_last_requested_at + interval '60 seconds' - v_now)))::integer
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'retry_after_seconds', v_retry_after,
      'reason', 'minimum_interval'
    );
  END IF;

  IF v_window_started_at <= v_now - interval '15 minutes' THEN
    UPDATE public.recovery_request_limits
      SET window_started_at = v_now,
          request_count = 1,
          last_requested_at = v_now
      WHERE user_id = p_user_id;

    RETURN jsonb_build_object(
      'allowed', true,
      'retry_after_seconds', 0,
      'remaining', 2
    );
  END IF;

  IF v_request_count >= 3 THEN
    v_retry_after := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (v_window_started_at + interval '15 minutes' - v_now)))::integer
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'retry_after_seconds', v_retry_after,
      'reason', 'window_limit'
    );
  END IF;

  UPDATE public.recovery_request_limits
    SET request_count = request_count + 1,
        last_requested_at = v_now
    WHERE user_id = p_user_id;

  RETURN jsonb_build_object(
    'allowed', true,
    'retry_after_seconds', 0,
    'remaining', 2 - v_request_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.consume_recovery_request_slot(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_recovery_request_slot(uuid) TO service_role;
