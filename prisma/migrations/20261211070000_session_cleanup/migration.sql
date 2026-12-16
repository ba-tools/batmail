-- Sessions that ended (expired, or signed out) more than 30 days ago are
-- deleted by the worker's daily cleanup. The worker still has no privilege
-- on the sessions table: it may only call this function, which decides the
-- cutoff itself and so can never remove a live or recently ended session.
-- A push device of a deleted session keeps working only as far as its own
-- row says (its session link is cleared by the foreign key).
CREATE FUNCTION private.delete_ended_sessions() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  cutoff TIMESTAMPTZ := CURRENT_TIMESTAMP - INTERVAL '30 days';
  removed INTEGER;
BEGIN
  DELETE FROM public.sessions
  WHERE expires_at < cutoff
     OR (revoked_at IS NOT NULL AND revoked_at < cutoff);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;

REVOKE ALL ON FUNCTION private.delete_ended_sessions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.delete_ended_sessions() TO batmail_worker;
