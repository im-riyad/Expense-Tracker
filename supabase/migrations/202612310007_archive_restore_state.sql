-- Extend archive lifecycle to represent a restored month without mutating
-- the immutable archive object or its historical verification metadata.

ALTER TABLE public.archive_manifests
  DROP CONSTRAINT IF EXISTS archive_manifests_status_check;

ALTER TABLE public.archive_manifests
  ADD CONSTRAINT archive_manifests_status_check
  CHECK (status IN ('preparing', 'uploaded', 'verified', 'committed', 'restored', 'failed', 'abandoned'));

ALTER TABLE public.archive_manifests
  ADD COLUMN IF NOT EXISTS restored_at timestamptz;

ALTER TABLE public.archive_manifests
  DROP CONSTRAINT IF EXISTS archive_manifests_restored_has_timestamps;

ALTER TABLE public.archive_manifests
  ADD CONSTRAINT archive_manifests_restored_has_timestamps
  CHECK (
    status <> 'restored'
    OR (committed_at IS NOT NULL AND restored_at IS NOT NULL)
  );

COMMENT ON COLUMN public.archive_manifests.restored_at IS
  'Time the archived month was restored into the active transaction layer; the immutable archive object remains retained.';
