-- Developer Control Center: Development Management
-- These records are private operational data and are accessed only through
-- the developer-api Edge Function after server-side developer authorization.

CREATE TABLE IF NOT EXISTS public.developer_roadmap_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 180),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 8000),
  status text NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned', 'in_progress', 'blocked', 'completed', 'cancelled')),
  priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  category text NOT NULL DEFAULT 'feature'
    CHECK (category IN ('feature', 'improvement', 'maintenance', 'security', 'infrastructure', 'documentation')),
  target_version text CHECK (target_version IS NULL OR char_length(target_version) <= 40),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS developer_roadmap_status_order_idx
  ON public.developer_roadmap_items (status, sort_order, created_at DESC);

CREATE TABLE IF NOT EXISTS public.developer_issues (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 180),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 8000),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'investigating', 'fixed', 'wont_fix')),
  severity text NOT NULL DEFAULT 'normal'
    CHECK (severity IN ('low', 'normal', 'high', 'critical')),
  source_feedback_id bigint REFERENCES public.user_feedback(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE INDEX IF NOT EXISTS developer_issues_status_created_idx
  ON public.developer_issues (status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.developer_releases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version text NOT NULL UNIQUE CHECK (char_length(trim(version)) BETWEEN 1 AND 40),
  title text NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 180),
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 12000),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'published')),
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS developer_releases_status_date_idx
  ON public.developer_releases (status, released_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS public.developer_notes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 180),
  body text NOT NULL CHECK (char_length(trim(body)) BETWEEN 1 AND 12000),
  note_type text NOT NULL DEFAULT 'general'
    CHECK (note_type IN ('general', 'technical', 'decision', 'todo')),
  pinned boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS developer_notes_pinned_updated_idx
  ON public.developer_notes (pinned DESC, updated_at DESC);

ALTER TABLE public.developer_roadmap_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.developer_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.developer_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.developer_notes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.developer_roadmap_items,
  public.developer_issues,
  public.developer_releases,
  public.developer_notes
FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.developer_roadmap_items,
  public.developer_issues,
  public.developer_releases,
  public.developer_notes
TO service_role;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
