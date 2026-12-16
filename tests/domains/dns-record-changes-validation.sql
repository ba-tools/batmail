-- What batmail did to a DNS record is kept as it did it.
-- - A changed record keeps its earlier value; a created or adopted one has none.
-- - An adopted record is never marked undone: it was never batmail's.
-- - Only the web runtime reads and writes the rows; nobody deletes them.
-- Runs in the validation transaction, which is rolled back.

DO $$
DECLARE
  d UUID := gen_random_uuid();
  refused BOOLEAN;
BEGIN
  INSERT INTO public.domains (id, name) VALUES (d, 'changes.example.com');

  INSERT INTO public.dns_record_changes (domain_id, zone_id, record_id, action, type, name, content_set)
  VALUES (d, 'zone', 'rec-1', 'CREATED', 'MX', 'send.changes.example.com', 'feedback-smtp.us-east-1.amazonses.com');
  INSERT INTO public.dns_record_changes (domain_id, zone_id, record_id, action, type, name, content_before, content_set)
  VALUES (d, 'zone', 'rec-2', 'MODIFIED', 'TXT', 'changes.example.com', 'v=spf1 mx ~all', 'v=spf1 mx include:amazonses.com ~all');

  refused := false;
  BEGIN
    INSERT INTO public.dns_record_changes (domain_id, zone_id, record_id, action, type, name, content_set)
    VALUES (d, 'zone', 'rec-3', 'MODIFIED', 'TXT', 'changes.example.com', 'v=spf1 ~all');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a modified record without its earlier value was accepted'; END IF;

  refused := false;
  BEGIN
    INSERT INTO public.dns_record_changes (domain_id, zone_id, record_id, action, type, name, content_before, content_set)
    VALUES (d, 'zone', 'rec-4', 'CREATED', 'TXT', 'changes.example.com', 'before', 'after');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a created record with an earlier value was accepted'; END IF;

  refused := false;
  BEGIN
    INSERT INTO public.dns_record_changes (domain_id, zone_id, record_id, action, type, name, content_set, undone_at)
    VALUES (d, 'zone', 'rec-5', 'ADOPTED', 'TXT', 'changes.example.com', 'p=key', CURRENT_TIMESTAMP);
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an adopted record was marked undone'; END IF;

  IF has_table_privilege('batmail_web', 'public.dns_record_changes', 'DELETE')
     OR has_table_privilege('batmail_web', 'public.dns_record_changes', 'TRUNCATE')
     OR has_table_privilege('batmail_worker', 'public.dns_record_changes', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.dns_record_changes', 'INSERT, UPDATE, DELETE')
     OR EXISTS (
       SELECT 1 FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND table_name = 'dns_record_changes'
         AND grantee NOT IN ('batmail_web')
         AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.dns_record_changes'::regclass)
     ) THEN
    RAISE EXCEPTION 'dns_record_changes is open to a role that must not have it';
  END IF;
  IF NOT has_table_privilege('batmail_web', 'public.dns_record_changes', 'INSERT, UPDATE, SELECT') THEN
    RAISE EXCEPTION 'the web runtime cannot keep DNS changes';
  END IF;
END
$$;

SELECT 'dns_record_changes_validation=passed' AS validation_result;
