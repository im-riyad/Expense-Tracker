-- Additional read-only database disk estimate for the developer dashboard.
-- Includes the current database and WAL files; excludes system-reserved disk overhead.

CREATE OR REPLACE FUNCTION public.developer_cloud_disk_metrics()
RETURNS TABLE (
  database_size_bytes bigint,
  wal_size_bytes bigint,
  estimated_used_bytes bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_database_bytes bigint;
  v_wal_bytes bigint;
BEGIN
  SELECT pg_catalog.pg_database_size(pg_catalog.current_database())::bigint
    INTO v_database_bytes;

  SELECT COALESCE(pg_catalog.sum(size), 0)::bigint
    INTO v_wal_bytes
    FROM pg_catalog.pg_ls_waldir();

  RETURN QUERY
  SELECT
    v_database_bytes,
    v_wal_bytes,
    v_database_bytes + v_wal_bytes;
END;
$$;

COMMENT ON FUNCTION public.developer_cloud_disk_metrics() IS
  'Returns a database-plus-WAL disk estimate for the authorized developer dashboard; system-reserved overhead is excluded.';

REVOKE ALL ON FUNCTION public.developer_cloud_disk_metrics()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.developer_cloud_disk_metrics()
  TO service_role;
