-- Minimal, privacy-preserving application telemetry.
-- Events contain operational categories only; never store error text, stacks,
-- URLs, transaction data, credentials, or encryption material.

CREATE TABLE IF NOT EXISTS public.app_monitoring_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type text NOT NULL
    CHECK (event_type IN (
      'runtime_error',
      'unhandled_rejection',
      'sync_failure',
      'service_worker_failure'
    )),
  app_version text NOT NULL DEFAULT 'unknown'
    CHECK (char_length(app_version) BETWEEN 1 AND 30),
  browser_family text NOT NULL DEFAULT 'Other'
    CHECK (browser_family IN ('Chrome', 'Edge', 'Firefox', 'Safari', 'Other')),
  device_type text NOT NULL DEFAULT 'unknown'
    CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'unknown')),
  error_name text
    CHECK (error_name IS NULL OR char_length(error_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_monitoring_events_created_idx
  ON public.app_monitoring_events (created_at DESC);

CREATE INDEX IF NOT EXISTS app_monitoring_events_type_created_idx
  ON public.app_monitoring_events (event_type, created_at DESC);

ALTER TABLE public.app_monitoring_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.app_monitoring_events
  FROM PUBLIC, anon, authenticated;

GRANT INSERT ON TABLE public.app_monitoring_events TO authenticated;
GRANT SELECT ON TABLE public.app_monitoring_events TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.app_monitoring_events_id_seq TO authenticated, service_role;

CREATE POLICY "Users can submit their own operational telemetry"
  ON public.app_monitoring_events
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);
