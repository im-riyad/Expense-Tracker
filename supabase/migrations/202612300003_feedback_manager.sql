-- Developer-only workflow fields for user-submitted feedback.
ALTER TABLE public.user_feedback
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'reviewing', 'planned', 'resolved', 'closed')),
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Private notes are visible only to the developer API (service role).
CREATE TABLE IF NOT EXISTS public.user_feedback_notes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  feedback_id bigint NOT NULL
    REFERENCES public.user_feedback(id) ON DELETE CASCADE,
  developer_user_id uuid NOT NULL,
  note text NOT NULL CHECK (char_length(note) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Audit trail for status and priority changes, plus note creation.
CREATE TABLE IF NOT EXISTS public.user_feedback_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  feedback_id bigint NOT NULL
    REFERENCES public.user_feedback(id) ON DELETE CASCADE,
  developer_user_id uuid NOT NULL,
  event_type text NOT NULL
    CHECK (event_type IN ('status_changed', 'priority_changed', 'note_added')),
  old_value text,
  new_value text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_feedback_status_created_idx
  ON public.user_feedback (status, created_at DESC);

CREATE INDEX IF NOT EXISTS user_feedback_notes_feedback_created_idx
  ON public.user_feedback_notes (feedback_id, created_at DESC);

CREATE INDEX IF NOT EXISTS user_feedback_events_feedback_created_idx
  ON public.user_feedback_events (feedback_id, created_at DESC);

ALTER TABLE public.user_feedback_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_feedback_events ENABLE ROW LEVEL SECURITY;

-- No browser-authenticated user can read or modify developer notes/audit data.
REVOKE ALL ON TABLE public.user_feedback_notes
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.user_feedback_events
  FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_feedback
  TO service_role;
GRANT ALL ON TABLE public.user_feedback_notes TO service_role;
GRANT ALL ON TABLE public.user_feedback_events TO service_role;

GRANT USAGE, SELECT ON SEQUENCE public.user_feedback_notes_id_seq TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.user_feedback_events_id_seq TO service_role;
