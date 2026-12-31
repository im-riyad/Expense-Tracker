-- Expand private developer issues into a practical engineering workflow.
-- Additive only: existing issue records and their current values are preserved.

ALTER TABLE public.developer_issues
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS component text,
  ADD COLUMN IF NOT EXISTS app_version text,
  ADD COLUMN IF NOT EXISTS environment text,
  ADD COLUMN IF NOT EXISTS reproduction_steps text,
  ADD COLUMN IF NOT EXISTS expected_result text,
  ADD COLUMN IF NOT EXISTS actual_result text,
  ADD COLUMN IF NOT EXISTS assignee text,
  ADD COLUMN IF NOT EXISTS resolution text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_priority_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_priority_check
      CHECK (priority IN ('low', 'normal', 'high', 'urgent'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_component_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_component_length_check
      CHECK (component IS NULL OR char_length(component) <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_app_version_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_app_version_length_check
      CHECK (app_version IS NULL OR char_length(app_version) <= 40);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_environment_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_environment_length_check
      CHECK (environment IS NULL OR char_length(environment) <= 160);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_reproduction_steps_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_reproduction_steps_length_check
      CHECK (reproduction_steps IS NULL OR char_length(reproduction_steps) <= 8000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_expected_result_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_expected_result_length_check
      CHECK (expected_result IS NULL OR char_length(expected_result) <= 4000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_actual_result_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_actual_result_length_check
      CHECK (actual_result IS NULL OR char_length(actual_result) <= 4000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_assignee_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_assignee_length_check
      CHECK (assignee IS NULL OR char_length(assignee) <= 120);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.developer_issues'::regclass
      AND conname = 'developer_issues_resolution_length_check'
  ) THEN
    ALTER TABLE public.developer_issues
      ADD CONSTRAINT developer_issues_resolution_length_check
      CHECK (resolution IS NULL OR char_length(resolution) <= 8000);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS developer_issues_priority_status_created_idx
  ON public.developer_issues (priority, status, created_at DESC);
