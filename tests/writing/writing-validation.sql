-- Signatures, the include-signature flag, and contacts.
-- - Contacts are counted by the trigger as a copy lands: a sent copy counts
--   its To, Cc and Bcc, a received copy its sender; nothing else writes them.
-- - Only the runtime logins have access; the web reads and deletes, never
--   writes, and the worker only reads.
-- Runs in the validation transaction, which is rolled back.

DO $$
DECLARE
  d UUID := gen_random_uuid();
  a UUID := gen_random_uuid();
  t UUID := gen_random_uuid();
  m_in UUID := gen_random_uuid();
  m_out UUID := gen_random_uuid();
  m_bad UUID := gen_random_uuid();
  row_count INTEGER;
  refused BOOLEAN;
BEGIN
  INSERT INTO public.domains (id, name) VALUES (d, 'writing.example.com');
  INSERT INTO public.accounts (id, domain_id, email_address) VALUES (a, d, 'hello@writing.example.com');
  INSERT INTO public.threads (id) VALUES (t);

  -- A received copy counts its sender, once per copy.
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, from_name, subject)
  VALUES (m_in, t, 'INBOUND', 'READY', CURRENT_TIMESTAMP, ' Anna@Example.com ', 'Anna', 'Hi');
  INSERT INTO public.mailbox_items (message_id, account_id, folder) VALUES (m_in, a, 'INBOX');
  INSERT INTO public.mailbox_items (message_id, account_id, folder) VALUES (m_in, a, 'INBOX')
    ON CONFLICT DO NOTHING;
  IF (SELECT received_count FROM public.contacts WHERE account_id = a AND normalized_address = 'anna@example.com') IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'a received copy was not counted once';
  END IF;

  -- A sent copy counts To, Cc and Bcc, not Reply-To, and skips what isn't an address.
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject)
  VALUES (m_out, t, 'OUTBOUND', 'STAGING', NULL, 'hello@writing.example.com', 'Out');
  INSERT INTO public.message_recipients (message_id, type, address, normalized_address, display_name, ordinal)
  VALUES (m_out, 'TO', 'anna@example.com', 'anna@example.com', 'Anna Lindqvist', 0),
         (m_out, 'CC', 'omar@example.com', 'omar@example.com', NULL, 0),
         (m_out, 'BCC', 'b@example.com', 'b@example.com', NULL, 0),
         (m_out, 'REPLY_TO', 'replies@example.com', 'replies@example.com', NULL, 0),
         (m_out, 'TO', 'two@example.com, three@example.net', 'two@example.com, three@example.net', NULL, 1);
  UPDATE public.messages SET status = 'READY', ready_at = CURRENT_TIMESTAMP WHERE id = m_out;
  INSERT INTO public.mailbox_items (message_id, account_id, folder, is_read) VALUES (m_out, a, 'SENT', true);
  SELECT count(*) INTO row_count FROM public.contacts WHERE account_id = a;
  -- Anna (already counted), Omar and the Bcc.
  IF row_count <> 3 THEN
    RAISE EXCEPTION 'a sent copy left % contacts, not 3', row_count;
  END IF;
  IF (SELECT sent_count || '/' || received_count || '/' || display_name FROM public.contacts
      WHERE account_id = a AND normalized_address = 'anna@example.com') IS DISTINCT FROM '1/1/Anna Lindqvist' THEN
    RAISE EXCEPTION 'a contact''s counts or name are wrong';
  END IF;
  IF EXISTS (SELECT 1 FROM public.contacts WHERE account_id = a AND normalized_address IN ('replies@example.com', 'two@example.com, three@example.net')) THEN
    RAISE EXCEPTION 'a Reply-To or a malformed address became a contact';
  END IF;

  -- Junk in a sender is never a contact.
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject)
  -- Truly malformed: "Name <address>" is how received mail stores a named
  -- sender, and that counts.
  VALUES (m_bad, t, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'Undisclosed recipients:;', 'Bad');
  INSERT INTO public.mailbox_items (message_id, account_id, folder) VALUES (m_bad, a, 'INBOX');
  IF (SELECT count(*) FROM public.contacts WHERE account_id = a) <> 3 THEN
    RAISE EXCEPTION 'a malformed sender became a contact';
  END IF;

  -- Counts can't go negative, and addresses are stored lower case.
  refused := false;
  BEGIN
    UPDATE public.contacts SET sent_count = -1 WHERE account_id = a;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a negative count was accepted'; END IF;

  -- Privileges: the web reads and deletes, the worker reads; nobody else
  -- has anything, and only the triggers count.
  IF NOT has_table_privilege('batmail_web', 'public.contacts', 'SELECT')
     OR NOT has_table_privilege('batmail_web', 'public.contacts', 'DELETE')
     OR has_table_privilege('batmail_web', 'public.contacts', 'INSERT')
     OR has_table_privilege('batmail_web', 'public.contacts', 'UPDATE') THEN
    RAISE EXCEPTION 'the web role''s contact privileges are wrong';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.contacts', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.contacts', 'INSERT')
     OR has_table_privilege('batmail_worker', 'public.contacts', 'UPDATE')
     OR has_table_privilege('batmail_worker', 'public.contacts', 'DELETE') THEN
    RAISE EXCEPTION 'the worker''s contact privileges are wrong';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = 'contacts'
      AND grantee NOT IN ('batmail_web', 'batmail_worker')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.contacts'::regclass)
  ) THEN
    RAISE EXCEPTION 'a role other than the runtime logins can read contacts';
  END IF;
  IF has_function_privilege('batmail_web', 'private.count_contact(uuid, text, text, boolean, timestamptz)', 'EXECUTE')
     OR has_function_privilege('batmail_worker', 'private.count_contact(uuid, text, text, boolean, timestamptz)', 'EXECUTE')
     OR has_function_privilege('batmail_web', 'private.count_inbound_contact(uuid, text, text, timestamptz)', 'EXECUTE')
     OR has_function_privilege('batmail_worker', 'private.count_inbound_contact(uuid, text, text, timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'a role can count contacts directly';
  END IF;

  -- Deleting an address's row takes its contacts (they belong to it).
  IF (SELECT confdeltype FROM pg_constraint WHERE conname = 'contacts_account_fkey') <> 'c' THEN
    RAISE EXCEPTION 'contacts don''t go with their address';
  END IF;

  -- Signatures are bounded; a new draft includes one.
  refused := false;
  BEGIN
    UPDATE public.accounts SET signature_html = repeat('x', 20001) WHERE id = a;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an oversized signature was accepted'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'drafts' AND column_name = 'include_signature'
      AND is_nullable = 'NO' AND column_default = 'true'
  ) THEN
    RAISE EXCEPTION 'drafts.include_signature is missing or not on by default';
  END IF;
END
$$;

SELECT 'writing_validation=passed' AS validation_result;
