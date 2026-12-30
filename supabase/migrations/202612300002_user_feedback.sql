-- Users may submit feedback for their own account, but cannot read submissions.
CREATE TABLE IF NOT EXISTS public.user_feedback (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('suggestion', 'bug')),
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_feedback ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_feedback FROM PUBLIC, anon, authenticated;
GRANT INSERT ON TABLE public.user_feedback TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.user_feedback_id_seq TO authenticated;

CREATE POLICY "Users can submit their own feedback"
  ON public.user_feedback
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);
