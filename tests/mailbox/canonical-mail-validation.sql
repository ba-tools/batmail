DO $$
DECLARE
  rls_count INTEGER;
  outside_privilege_count INTEGER;
  worker_table_count INTEGER;
BEGIN
  -- Every completed receipt points at its canonical message.
  IF EXISTS (
    SELECT 1
    FROM public.inbound_receipts receipt
    WHERE receipt.status = 'completed'
      AND NOT EXISTS (
        SELECT 1
        FROM public.messages message
        WHERE message.id = receipt.message_id
      )
  ) THEN
    RAISE EXCEPTION 'Inbound receipt canonical mapping mismatch';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.inbound_receipts'::regclass
      AND contype = 'f'
      AND confrelid = 'public.messages'::regclass
  ) THEN
    RAISE EXCEPTION 'Inbound receipts do not reference their canonical message';
  END IF;

  -- Mail tables are guarded by grants alone, not row-level security.
  SELECT count(*) INTO rls_count
  FROM pg_class table_class
  JOIN pg_namespace schema_namespace
    ON schema_namespace.oid = table_class.relnamespace
  WHERE schema_namespace.nspname = 'public'
    AND table_class.relname IN (
      'threads',
      'messages',
      'message_recipients',
      'mailbox_items',
      'drafts',
      'draft_recipients',
      'message_attachments',
      'storage_objects',
      'delivery_attempts'
    )
    AND table_class.relrowsecurity;
  IF rls_count <> 0 THEN
    RAISE EXCEPTION 'Canonical mail table unexpectedly has row-level security';
  END IF;

  SELECT count(*) INTO outside_privilege_count
  FROM information_schema.role_table_grants
  WHERE grantee NOT IN ('batmail_web', 'batmail_worker')
    AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.messages'::regclass)
    AND table_schema = 'public'
    AND table_name IN (
      'threads',
      'messages',
      'message_recipients',
      'mailbox_items',
      'drafts',
      'draft_recipients',
      'message_attachments',
      'storage_objects',
      'delivery_attempts'
    );
  IF outside_privilege_count <> 0 THEN
    RAISE EXCEPTION 'A role other than the runtime logins has canonical mail table privileges';
  END IF;

  SELECT count(DISTINCT table_name) INTO worker_table_count
  FROM information_schema.role_table_grants
  WHERE grantee = 'batmail_worker'
    AND table_schema = 'public'
    AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE')
    AND table_name IN (
      'threads',
      'messages',
      'message_recipients',
      'mailbox_items',
      'message_attachments',
      'storage_objects',
      'delivery_attempts'
    );
  IF worker_table_count <> 7 THEN
    RAISE EXCEPTION 'Worker canonical mail grants are incomplete';
  END IF;

  -- The worker never deletes canonical mail and never writes drafts beyond
  -- erasing a purged sent message's draft (its words and recipients); only
  -- recipient rows of a staging message may be replaced.
  IF has_table_privilege('batmail_worker', 'public.threads', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.messages', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.mailbox_items', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.message_attachments', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.storage_objects', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.delivery_attempts', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.drafts', 'INSERT,UPDATE,DELETE')
    OR has_table_privilege('batmail_worker', 'public.draft_recipients', 'INSERT,UPDATE')
  THEN
    RAISE EXCEPTION 'Worker canonical mail grants exceed what background work needs';
  END IF;
END
$$;

SELECT 'canonical_mail_validation=passed' AS validation_result;
