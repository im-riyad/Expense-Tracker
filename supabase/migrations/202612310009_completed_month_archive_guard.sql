-- Enforce the completed-month boundary in PostgreSQL as the final safety gate.
-- Asia/Dhaka is the ExpenseTracker account's calendar timezone for date partitions.

CREATE OR REPLACE FUNCTION public.guard_archive_completed_month()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current_month date;
BEGIN
  IF NEW.status = 'committed' THEN
    v_current_month := date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka')::date;
    IF NEW.period >= v_current_month THEN
      RAISE EXCEPTION 'Only a fully completed previous month can be archived'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS archive_manifests_completed_month_guard
  ON public.archive_manifests;
CREATE TRIGGER archive_manifests_completed_month_guard
  BEFORE INSERT OR UPDATE OF status, period
  ON public.archive_manifests
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_archive_completed_month();

REVOKE ALL ON FUNCTION public.guard_archive_completed_month()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_archive_completed_month()
  TO service_role;

COMMENT ON FUNCTION public.guard_archive_completed_month() IS
  'Prevents any archive lifecycle path from committing current or future month transaction payloads.';
