-- Finished jobs are deleted by the worker's daily cleanup: those that
-- succeeded or were cancelled after 14 days, those that gave up after 90.
-- The worker still may not delete jobs itself: it may only call this
-- function, which decides the cutoffs, so a waiting or running job is never
-- removed. A deleted job's key is free again; every job that could be queued
-- again with the same key checks its own work first.
CREATE FUNCTION private.delete_finished_jobs() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  removed INTEGER;
BEGIN
  DELETE FROM public.jobs
  WHERE (status IN ('SUCCEEDED', 'CANCELLED') AND completed_at < CURRENT_TIMESTAMP - INTERVAL '14 days')
     OR (status = 'DEAD_LETTER' AND dead_lettered_at < CURRENT_TIMESTAMP - INTERVAL '90 days');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;

REVOKE ALL ON FUNCTION private.delete_finished_jobs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.delete_finished_jobs() TO batmail_worker;

-- The cleanup finds old finished jobs without reading the whole table.
CREATE INDEX idx_jobs_finished ON public.jobs USING btree (completed_at) WHERE (status IN ('SUCCEEDED', 'CANCELLED'));
