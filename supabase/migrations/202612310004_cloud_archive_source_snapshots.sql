-- Store the exact source record revision set so the server can revalidate
-- it after upload and before any later archive commit operation.
ALTER TABLE public.archive_manifests
  ADD COLUMN IF NOT EXISTS source_snapshot jsonb;

ALTER TABLE public.archive_manifests
  ADD CONSTRAINT archive_manifests_source_snapshot_array
  CHECK (
    source_snapshot IS NULL
    OR jsonb_typeof(source_snapshot) = 'array'
  );

COMMENT ON COLUMN public.archive_manifests.source_snapshot IS
  'Server-validated record IDs and local/server revisions used to build this archive. Contains no financial payload.';
