-- The worker login: its attributes, its exact table and column grants, the
-- functions it may run, and the row-level security that narrows it on the
-- three tables that have it. Runs after all migrations, in the validation
-- transaction.

DO $$
DECLARE
  expected JSONB := jsonb_build_object(
    'accounts', 'SELECT',
    'address_aliases', 'SELECT',
    'contacts', 'SELECT',
    'domain_dns_records', 'SELECT',
    'domain_provider_setups', 'SELECT',
    'domains', 'SELECT',
    'drafts', 'SELECT',
    'provider_connection_credentials', 'SELECT',
    'provider_connections', 'SELECT',
    'routing_rules', 'SELECT',
    'sender_reputations', 'SELECT',
    'mail_retention_policies', 'SELECT',
    'delivery_attempts', 'SELECT,INSERT,UPDATE',
    'domain_auth_checks', 'SELECT,INSERT,UPDATE',
    'inbound_receipts', 'SELECT,INSERT,UPDATE',
    'jobs', 'SELECT,INSERT,UPDATE',
    'mailbox_items', 'SELECT,INSERT,UPDATE',
    'message_attachments', 'SELECT,INSERT,UPDATE',
    'messages', 'SELECT,INSERT,UPDATE',
    'outbox_events', 'SELECT,INSERT,UPDATE',
    'storage_objects', 'SELECT,INSERT,UPDATE',
    'threads', 'SELECT,INSERT,UPDATE',
    'message_recipients', 'SELECT,INSERT,UPDATE,DELETE',
    'draft_recipients', 'SELECT,DELETE',
    'draft_attachments', 'SELECT,UPDATE',
    'push_devices', 'SELECT,UPDATE',
    'provider_mail_events', 'SELECT,INSERT',
    'suppressed_addresses', 'SELECT,INSERT',
    'audit_events', 'INSERT',
    'vault_items', 'SELECT,DELETE',
    'backup_settings', 'SELECT',
    'release_checks', 'SELECT,INSERT,UPDATE',
    'health_signals', 'SELECT,INSERT,UPDATE'
  );
  table_row RECORD;
  held TEXT;
  columns TEXT[];
  policies TEXT[];
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'batmail_worker'
      AND rolcanlogin
      AND NOT rolinherit
      AND NOT rolsuper
      AND NOT rolbypassrls
      AND NOT rolcreatedb
      AND NOT rolcreaterole
      AND NOT rolreplication
  ) THEN
    RAISE EXCEPTION 'Worker login attributes are not least-privilege';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.member
    WHERE r.rolname = 'batmail_worker'
  ) THEN
    RAISE EXCEPTION 'Worker login is a member of another role';
  END IF;

  -- Table-level verbs, table by table, exactly as intended. Anything not
  -- listed (sessions, trusted_senders, dns_record_changes, the migration
  -- history) is closed to the worker.
  FOR table_row IN
    SELECT c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname
  LOOP
    SELECT coalesce(string_agg(verb, ',' ORDER BY ordinal), '')
    INTO held
    FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
      WITH ORDINALITY AS v(verb, ordinal)
    WHERE has_table_privilege('batmail_worker', format('public.%I', table_row.relname), verb);

    IF held IS DISTINCT FROM coalesce(expected ->> table_row.relname, '') THEN
      RAISE EXCEPTION 'Worker holds % on %, expected %',
        nullif(held, ''), table_row.relname, coalesce(expected ->> table_row.relname, 'nothing');
    END IF;
  END LOOP;

  IF has_table_privilege('batmail_worker', 'public.sessions', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege('batmail_worker', 'public.sessions', 'SELECT,INSERT,UPDATE,REFERENCES')
  THEN
    RAISE EXCEPTION 'Worker can reach sessions';
  END IF;

  -- Column grants: the worker attaches an event to a delivery, records
  -- webhook health and DNS verification (and the row's updated_at), reads back only the id of an
  -- audit row it wrote, and
  -- erases the words of a draft whose sent message the Trash policy purged.
  SELECT array_agg(c.relname || '.' || a.attname || ':' || acl.privilege_type
                   ORDER BY c.relname, a.attname, acl.privilege_type)
  INTO columns
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
  WHERE n.nspname = 'public'
    AND a.attacl IS NOT NULL
    AND acl.grantee = 'batmail_worker'::regrole;
  IF columns IS DISTINCT FROM ARRAY[
    'audit_events.id:SELECT',
    'backup_settings.id:INSERT',
    'backup_settings.last_bytes:INSERT',
    'backup_settings.last_bytes:UPDATE',
    'backup_settings.last_error_code:INSERT',
    'backup_settings.last_error_code:UPDATE',
    'backup_settings.last_file_name:INSERT',
    'backup_settings.last_file_name:UPDATE',
    'backup_settings.last_finished_at:INSERT',
    'backup_settings.last_finished_at:UPDATE',
    'backup_settings.last_result:INSERT',
    'backup_settings.last_result:UPDATE',
    'backup_settings.last_started_at:INSERT',
    'backup_settings.last_started_at:UPDATE',
    'domain_dns_records.checked_at:UPDATE',
    'domain_dns_records.lookup_status:UPDATE',
    'domain_dns_records.lookup_value:UPDATE',
    'domain_dns_records.status:UPDATE',
    'domain_provider_setups.updated_at:UPDATE',
    'domain_provider_setups.verification_checked_at:UPDATE',
    'domain_provider_setups.verification_requested_at:UPDATE',
    'domain_provider_setups.verification_status:UPDATE',
    'domain_provider_setups.webhook_last_valid_at:UPDATE',
    'domain_provider_setups.webhook_status:UPDATE',
    'domains.dns_check_next_at:UPDATE',
    'domains.dns_checked_at:UPDATE',
    'domains.updated_at:UPDATE',
    'domains.verification_checked_at:UPDATE',
    'domains.verification_status:UPDATE',
    'domains.verified:UPDATE',
    'drafts.html_body:UPDATE',
    'drafts.revision:UPDATE',
    'drafts.subject:UPDATE',
    'drafts.text_body:UPDATE',
    'drafts.updated_at:UPDATE',
    'provider_mail_events.delivery_attempt_id:UPDATE'
  ] THEN
    RAISE EXCEPTION 'Worker column grants are not least-privilege: %', columns;
  END IF;

  -- Private functions run from triggers; only the thread merge and the
  -- cleanup of long-ended sessions are callable.
  SELECT array_agg(p.proname ORDER BY p.proname)
  INTO columns
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private'
    AND has_function_privilege('batmail_worker', p.oid, 'EXECUTE');
  IF columns IS DISTINCT FROM ARRAY['delete_ended_sessions', 'delete_finished_jobs', 'merge_sent_copy_threads'] THEN
    RAISE EXCEPTION 'Worker can call private functions: %', columns;
  END IF;

  -- Row-level security: on exactly three tables, and the worker's policies
  -- on them are exactly these.
  SELECT array_agg(tablename || '.' || policyname || ':' || cmd
                   ORDER BY tablename, policyname)
  INTO policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND 'batmail_worker' = ANY (roles);
  IF policies IS DISTINCT FROM ARRAY[
    'domain_provider_setups.batmail_worker_record_notices:UPDATE',
    'domain_provider_setups.batmail_worker_record_verification:UPDATE',
    'domain_provider_setups.batmail_worker_select:SELECT',
    'provider_mail_events.batmail_worker_attach_unmatched:UPDATE',
    'provider_mail_events.batmail_worker_insert:INSERT',
    'provider_mail_events.batmail_worker_select:SELECT',
    'vault_items.batmail_worker_delete_push_subscription:DELETE',
    'vault_items.batmail_worker_select:SELECT'
  ] THEN
    RAISE EXCEPTION 'Worker policy set is not the intended one: %', policies;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND (permissive <> 'PERMISSIVE' OR cardinality(roles) <> 1
           OR roles[1] NOT IN ('batmail_web', 'batmail_worker'))
  ) THEN
    RAISE EXCEPTION 'A policy applies to a role other than one runtime login';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'vault_items'
      AND policyname = 'batmail_worker_select'
      AND qual LIKE '%DOMAIN_RESEND_API_KEY%'
      AND qual LIKE '%PROVIDER_CLOUDFLARE_CREDENTIAL%'
      AND qual LIKE '%PROVIDER_SES_CREDENTIAL%'
      AND qual LIKE '%PUSH_SUBSCRIPTION%'
      AND qual NOT LIKE '%WEBHOOK_SECRET%'
      AND qual NOT LIKE '%RELAY_SIGNING_SECRET%'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'vault_items'
      AND policyname = 'batmail_worker_delete_push_subscription'
      AND qual LIKE '%PUSH_SUBSCRIPTION%'
      AND qual NOT LIKE '%ANY%'
  ) THEN
    RAISE EXCEPTION 'Worker vault policies are not purpose-restricted';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'domain_provider_setups'
      AND policyname = 'batmail_worker_record_notices'
      AND qual LIKE '%ses%' AND with_check LIKE '%ses%'
  ) THEN
    RAISE EXCEPTION 'Worker setup updates are not limited to SES setups';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'domain_provider_setups'
      AND policyname = 'batmail_worker_record_verification'
      AND qual LIKE '%<> ''VERIFIED''%' AND qual LIKE '%dns_check_started_at IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION 'Worker verification updates are not limited to domains being checked';
  END IF;

  -- The web login has one all-rows policy per RLS table.
  SELECT array_agg(tablename || '.' || policyname || ':' || cmd ORDER BY tablename)
  INTO policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND 'batmail_web' = ANY (roles);
  IF policies IS DISTINCT FROM ARRAY[
    'domain_provider_setups.batmail_web_all:ALL',
    'provider_mail_events.batmail_web_all:ALL',
    'vault_items.batmail_web_all:ALL'
  ] THEN
    RAISE EXCEPTION 'Web policy set is not the intended one: %', policies;
  END IF;
END
$$;

-- Behaviour: the worker sees and deletes only the vault items its policies
-- allow, and cannot change a vault item at all.
INSERT INTO public.vault_items
  (id, purpose, ciphertext, nonce, auth_tag, wrapped_data_key,
   wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version)
SELECT
  ('00000000-0000-4000-8000-0000000000' || lpad(ordinal::text, 2, '0'))::uuid,
  purpose::"VaultSecretPurpose",
  '\x01'::bytea, decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'),
  decode(repeat('00', 32), 'hex'), decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), 1
FROM unnest(enum_range(NULL::"VaultSecretPurpose")::text[]) WITH ORDINALITY AS p(purpose, ordinal);

SET LOCAL ROLE batmail_worker;

DO $$
DECLARE
  visible TEXT[];
  removed INTEGER;
BEGIN
  SELECT array_agg(purpose::text ORDER BY purpose::text) INTO visible
  FROM public.vault_items
  WHERE id::text LIKE '00000000-0000-4000-8000-0000000000%';
  IF visible IS DISTINCT FROM ARRAY[
    'DOMAIN_RESEND_API_KEY', 'PROVIDER_CLOUDFLARE_CREDENTIAL',
    'PROVIDER_SES_CREDENTIAL', 'PUSH_SUBSCRIPTION'
  ] THEN
    RAISE EXCEPTION 'Worker sees the wrong vault items: %', visible;
  END IF;

  DELETE FROM public.vault_items
  WHERE id::text LIKE '00000000-0000-4000-8000-0000000000%'
    AND purpose <> 'PUSH_SUBSCRIPTION';
  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed <> 0 THEN
    RAISE EXCEPTION 'Worker deleted a vault item that is not a push subscription';
  END IF;

  BEGIN
    UPDATE public.vault_items SET key_version = 2
    WHERE id::text LIKE '00000000-0000-4000-8000-0000000000%';
    RAISE EXCEPTION 'Worker changed a vault item';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM public.sessions;
    RAISE EXCEPTION 'Worker read sessions';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM public.jobs;
    RAISE EXCEPTION 'Worker deleted jobs';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  DELETE FROM public.vault_items
  WHERE id::text LIKE '00000000-0000-4000-8000-0000000000%'
    AND purpose = 'PUSH_SUBSCRIPTION';
  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed <> 1 THEN
    RAISE EXCEPTION 'Worker could not remove a dead push subscription';
  END IF;
END
$$;

RESET ROLE;
SET LOCAL ROLE batmail_web;

DO $$
DECLARE
  visible INTEGER;
BEGIN
  SELECT count(*) INTO visible
  FROM public.vault_items
  WHERE id::text LIKE '00000000-0000-4000-8000-0000000000%';
  IF visible <> cardinality(enum_range(NULL::"VaultSecretPurpose")) - 1 THEN
    RAISE EXCEPTION 'Web login does not see every vault item (% visible)', visible;
  END IF;
END
$$;

RESET ROLE;

SELECT 'worker_role_validation=passed';
