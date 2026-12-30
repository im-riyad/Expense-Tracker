-- Read-only aggregate metrics for the developer Cloud & Storage dashboard.
-- No object names, paths, bucket names, or user content are returned.

CREATE OR REPLACE FUNCTION public.developer_cloud_storage_metrics()
RETURNS TABLE (
  database_size_bytes bigint,
  encrypted_records_size_bytes bigint,
  storage_objects_count bigint,
  storage_objects_size_bytes bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  SELECT
    pg_catalog.pg_database_size(pg_catalog.current_database())::bigint,
    COALESCE(
      pg_catalog.pg_total_relation_size(
        pg_catalog.to_regclass('public.encrypted_records')
      ),
      0
    )::bigint,
    COALESCE(objects.object_count, 0)::bigint,
    COALESCE(objects.object_size_bytes, 0)::bigint
  FROM (
    SELECT
      pg_catalog.count(*)::bigint AS object_count,
      pg_catalog.sum(
        CASE
          WHEN storage.objects.metadata ->> 'size' ~ '^[0-9]+$'
            THEN (storage.objects.metadata ->> 'size')::bigint
          ELSE 0
        END
      )::bigint AS object_size_bytes
    FROM storage.objects
  ) AS objects;
END;
$$;

COMMENT ON FUNCTION public.developer_cloud_storage_metrics() IS
  'Returns aggregate database and Supabase Storage usage for the authorized developer dashboard.';

REVOKE ALL ON FUNCTION public.developer_cloud_storage_metrics()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.developer_cloud_storage_metrics()
  TO service_role;
