CREATE TABLE IF NOT EXISTS public.app_analytics_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_type text NOT NULL
    CHECK (event_type IN ('app_session', 'feature_used')),
  feature_key text
    CHECK (
      feature_key IS NULL OR feature_key IN (
        'add_expense',
        'add_income',
        'add_debt',
        'view_history',
        'history_filter',
        'backup_export',
        'backup_import',
        'settings_open'
      )
    ),
  app_version text NOT NULL DEFAULT 'unknown'
    CHECK (char_length(app_version) BETWEEN 1 AND 30),
  browser_family text NOT NULL DEFAULT 'Other'
    CHECK (browser_family IN ('Chrome', 'Edge', 'Firefox', 'Safari', 'Other')),
  device_type text NOT NULL DEFAULT 'unknown'
    CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'unknown')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_analytics_feature_event_check CHECK (
    (event_type = 'feature_used' AND feature_key IS NOT NULL)
    OR (event_type = 'app_session' AND feature_key IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS app_analytics_events_created_idx
  ON public.app_analytics_events (created_at DESC);

CREATE INDEX IF NOT EXISTS app_analytics_events_type_created_idx
  ON public.app_analytics_events (event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS app_analytics_events_feature_created_idx
  ON public.app_analytics_events (feature_key, created_at DESC)
  WHERE feature_key IS NOT NULL;

ALTER TABLE public.app_analytics_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.app_analytics_events
  FROM PUBLIC, anon, authenticated;

GRANT INSERT ON TABLE public.app_analytics_events TO authenticated;
GRANT SELECT ON TABLE public.app_analytics_events TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.app_analytics_events_id_seq
  TO authenticated, service_role;

CREATE POLICY "Users can submit their own product analytics"
  ON public.app_analytics_events
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);
