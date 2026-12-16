-- Jobs, outbox events and audit events: their state constraints, queue
-- idempotency, append-only audit history, and who may touch them.
-- Runs after all migrations, in the validation transaction.

DO $$
DECLARE
  test_job_id UUID;
  test_audit_id UUID;
  outside_grant_count INTEGER;
BEGIN
  INSERT INTO public.jobs (
    queue,
    type,
    payload,
    correlation_id,
    idempotency_key
  )
  VALUES (
    'validation',
    'VALIDATION_JOB',
    '{"resourceId":"validation"}'::jsonb,
    gen_random_uuid(),
    'validation-job'
  )
  RETURNING id INTO test_job_id;

  BEGIN
    INSERT INTO public.jobs (
      queue,
      type,
      payload,
      status,
      correlation_id,
      idempotency_key
    )
    VALUES (
      'validation',
      'INVALID_RUNNING_JOB',
      '{}'::jsonb,
      'RUNNING',
      gen_random_uuid(),
      'invalid-running-job'
    );
    RAISE EXCEPTION 'A running job without a lease was accepted';
  EXCEPTION
    WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.jobs (
      queue,
      type,
      payload,
      correlation_id,
      idempotency_key
    )
    VALUES (
      'validation',
      'DUPLICATE_JOB',
      '{}'::jsonb,
      gen_random_uuid(),
      'validation-job'
    );
    RAISE EXCEPTION 'A duplicate queue idempotency key was accepted';
  EXCEPTION
    WHEN unique_violation THEN NULL;
  END;

  INSERT INTO public.audit_events (
    correlation_id,
    actor_type,
    source,
    action,
    target_type,
    target_id,
    result
  )
  VALUES (
    gen_random_uuid(),
    'SYSTEM',
    'migration_validation',
    'validate',
    'job',
    test_job_id::text,
    'SUCCEEDED'
  )
  RETURNING id INTO test_audit_id;

  BEGIN
    UPDATE public.audit_events
    SET result = 'FAILED'
    WHERE id = test_audit_id;
    RAISE EXCEPTION 'An audit event update was accepted';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM <> 'Audit events are append-only' THEN
        RAISE;
      END IF;
  END;

  BEGIN
    DELETE FROM public.audit_events
    WHERE id = test_audit_id;
    RAISE EXCEPTION 'An audit event delete was accepted';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM <> 'Audit events are append-only' THEN
        RAISE;
      END IF;
  END;

  -- Grants alone guard these tables: no row-level security, no policies,
  -- and nothing for any role but the two runtime logins.
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid IN ('public.jobs'::regclass, 'public.outbox_events'::regclass, 'public.audit_events'::regclass)
      AND relrowsecurity
  ) OR EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('jobs', 'outbox_events', 'audit_events')
  ) THEN
    RAISE EXCEPTION 'Queue and audit tables carry unexpected row-level security';
  END IF;

  SELECT count(*)
  INTO outside_grant_count
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name IN ('jobs', 'outbox_events', 'audit_events')
    AND grantee NOT IN ('batmail_web', 'batmail_worker')
    AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.jobs'::regclass);

  IF outside_grant_count <> 0 THEN
    RAISE EXCEPTION 'A role other than the runtime logins can reach queue or audit tables';
  END IF;

  IF has_table_privilege('batmail_web', 'public.audit_events', 'UPDATE')
    OR has_table_privilege('batmail_web', 'public.audit_events', 'DELETE')
    OR has_table_privilege('batmail_web', 'public.audit_events', 'TRUNCATE')
    OR has_table_privilege('batmail_worker', 'public.audit_events', 'UPDATE')
    OR has_table_privilege('batmail_worker', 'public.audit_events', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.audit_events', 'TRUNCATE')
  THEN
    RAISE EXCEPTION 'A runtime login can mutate audit history';
  END IF;

  IF has_table_privilege('batmail_worker', 'public.jobs', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.outbox_events', 'DELETE')
  THEN
    RAISE EXCEPTION 'The worker can delete queue rows';
  END IF;
END
$$;

SELECT 'durable_foundation_validation=passed';
