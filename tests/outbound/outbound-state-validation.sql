DO $$
DECLARE
  outside_privilege_count INTEGER;
  worker_event_update_columns TEXT[];
  has_rls BOOLEAN;
BEGIN
  SELECT relrowsecurity INTO has_rls
  FROM pg_class
  WHERE oid = 'public.provider_mail_events'::regclass;
  IF NOT has_rls THEN
    RAISE EXCEPTION 'Provider mail events must have RLS';
  END IF;

  -- Only the two runtime logins hold any grant on provider events.
  SELECT count(*) INTO outside_privilege_count
  FROM information_schema.role_table_grants
  WHERE grantee NOT IN ('batmail_web', 'batmail_worker')
    AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class
                    WHERE oid = 'public.provider_mail_events'::regclass)
    AND table_schema = 'public'
    AND table_name = 'provider_mail_events';
  IF outside_privilege_count <> 0 THEN
    RAISE EXCEPTION 'A role other than the runtime logins can access provider mail events';
  END IF;

  SELECT array_agg(column_name ORDER BY column_name)
  INTO worker_event_update_columns
  FROM information_schema.role_column_grants
  WHERE grantee = 'batmail_worker'
    AND table_schema = 'public'
    AND table_name = 'provider_mail_events'
    AND privilege_type = 'UPDATE';
  IF worker_event_update_columns IS DISTINCT FROM ARRAY['delivery_attempt_id'] THEN
    RAISE EXCEPTION
      'Worker provider-event UPDATE columns are not least-privilege: %',
      worker_event_update_columns;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'provider_mail_events'
      AND policyname = 'batmail_worker_attach_unmatched'
      AND 'batmail_worker' = ANY (roles)
      AND cmd = 'UPDATE'
      AND qual LIKE '%delivery_attempt_id IS NULL%'
      AND with_check LIKE '%delivery_attempt_id IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION 'Worker unmatched-event attachment policy is missing';
  END IF;

  INSERT INTO public.threads (id) VALUES ('00000000-0000-4000-8000-00000000c001');
  INSERT INTO public.messages
    (id, thread_id, direction, from_address, client_idempotency_key)
  VALUES
    ('00000000-0000-4000-8000-00000000c002', '00000000-0000-4000-8000-00000000c001',
     'OUTBOUND', 'sender@example.com', 'validation-original');
  BEGIN
    UPDATE public.messages
    SET client_idempotency_key = 'validation-mutation'
    WHERE id = '00000000-0000-4000-8000-00000000c002';
    RAISE EXCEPTION 'Message client idempotency identity was mutable';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Message client idempotency identity was mutable' THEN
        RAISE;
      END IF;
  END;
END
$$;

SELECT 'outbound_state_validation=passed' AS validation_result;
