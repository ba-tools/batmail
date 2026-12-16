-- Spam and attachment safety. A received copy keeps its score's reason
-- codes and the owner's mark; reputation is per address and only counts up
-- from zero; contacts leave spam out and count named senders; a
-- file's risk reasons are known codes, recorded only once looked at. The web
-- changes reputation, the worker only reads it (and contacts), and no other
-- role has anything. Runs in the validation transaction, which is
-- rolled back.

DO $$
DECLARE
  d UUID := gen_random_uuid();
  a UUID := gen_random_uuid();
  t UUID := gen_random_uuid();
  m_spam UUID := gen_random_uuid();
  m_named UUID := gen_random_uuid();
  m_file UUID := gen_random_uuid();
  item UUID;
  refused BOOLEAN;
BEGIN
  INSERT INTO public.domains (id, name) VALUES (d, 'spam.example.com');
  INSERT INTO public.accounts (id, domain_id, email_address)
  VALUES (a, d, 'hello@spam.example.com');
  INSERT INTO public.threads (id) VALUES (t);

  -- A copy that lands in Spam isn't a contact, until Not spam; then once.
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject)
  VALUES (m_spam, t, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'PayPal <service@phish.example.net>', 'Limited');
  INSERT INTO public.mailbox_items (message_id, account_id, folder, spam_score, spam_reasons)
  VALUES (m_spam, a, 'SPAM', 9.5, ARRAY['BRAND_IMPERSONATION', 'DECEPTIVE_LINK'])
  RETURNING id INTO item;
  IF EXISTS (SELECT 1 FROM public.contacts WHERE account_id = a) THEN
    RAISE EXCEPTION 'a copy in Spam became a contact';
  END IF;
  IF (SELECT contact_counted FROM public.mailbox_items WHERE id = item) THEN
    RAISE EXCEPTION 'a copy in Spam was marked as counted';
  END IF;
  UPDATE public.mailbox_items SET folder = 'INBOX', spam_verdict = 'HAM' WHERE id = item;
  UPDATE public.mailbox_items SET folder = 'SPAM' WHERE id = item;
  UPDATE public.mailbox_items SET folder = 'ARCHIVE' WHERE id = item;
  IF (SELECT received_count FROM public.contacts WHERE account_id = a AND normalized_address = 'service@phish.example.net') IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Not spam didn''t count the sender exactly once';
  END IF;
  IF (SELECT display_name FROM public.contacts WHERE account_id = a AND normalized_address = 'service@phish.example.net') IS DISTINCT FROM 'PayPal' THEN
    RAISE EXCEPTION 'a named sender''s name was lost';
  END IF;

  -- A named sender, as received mail stores it, is counted.
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject)
  VALUES (m_named, t, 'INBOUND', 'READY', CURRENT_TIMESTAMP, '"Lindqvist, Anna" <Anna@Lindqvist.example.net>', 'Hi');
  INSERT INTO public.mailbox_items (message_id, account_id, folder) VALUES (m_named, a, 'INBOX');
  IF NOT EXISTS (
    SELECT 1 FROM public.contacts
     WHERE account_id = a AND normalized_address = 'anna@lindqvist.example.net'
       AND display_name = 'Lindqvist, Anna' AND received_count = 1
  ) THEN
    RAISE EXCEPTION 'a named sender wasn''t counted as a contact';
  END IF;

  -- Reason codes only; marks are SPAM or HAM.
  refused := false;
  BEGIN
    UPDATE public.mailbox_items SET spam_reasons = ARRAY['Dear customer, click here'] WHERE id = item;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'spam reasons held text, not codes'; END IF;
  refused := false;
  BEGIN
    UPDATE public.mailbox_items SET spam_verdict = 'MAYBE' WHERE id = item;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an unknown spam mark was kept'; END IF;

  -- Reputation: per address, lower case, never below zero.
  INSERT INTO public.sender_reputations (account_id, kind, value, spam_count)
  VALUES (a, 'ADDRESS', 'service@phish.example.net', 1), (a, 'DOMAIN', 'phish.example.net', 1);
  refused := false;
  BEGIN
    INSERT INTO public.sender_reputations (account_id, kind, value) VALUES (a, 'ADDRESS', 'Service@Phish.example.net');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a reputation key wasn''t lower case'; END IF;
  refused := false;
  BEGIN
    UPDATE public.sender_reputations SET spam_count = -1 WHERE account_id = a AND kind = 'DOMAIN';
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a reputation count went below zero'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.sender_reputations (account_id, kind, value) VALUES (a, 'ADDRESS', 'service@phish.example.net');
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a sender had two reputations on one address'; END IF;

  -- A file's risk reasons are known codes, kept only once looked at.
  INSERT INTO public.messages (id, thread_id, direction, status, from_address, subject)
  VALUES (m_file, t, 'INBOUND', 'STAGING', 'x@example.com', 'File');
  refused := false;
  BEGIN
    INSERT INTO public.message_attachments (message_id, filename, risk_reasons, risk_checked_at)
    VALUES (m_file, 'a.exe', ARRAY['EVIL'], CURRENT_TIMESTAMP);
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an unknown risk reason was kept'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.message_attachments (message_id, filename, risk_reasons)
    VALUES (m_file, 'a.exe', ARRAY['EXECUTABLE']);
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'risk reasons were kept for a file never looked at'; END IF;
  INSERT INTO public.message_attachments (message_id, filename, scan_status, risk_reasons, risk_checked_at)
  VALUES (m_file, 'a.exe', 'UNSCANNED', ARRAY['EXECUTABLE'], CURRENT_TIMESTAMP);

  -- Roles: the web changes reputation; the worker reads it and contacts.
  IF NOT has_table_privilege('batmail_web', 'public.sender_reputations', 'INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'the web can''t record Spam marks';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.sender_reputations', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.sender_reputations', 'INSERT')
     OR has_table_privilege('batmail_worker', 'public.sender_reputations', 'UPDATE') THEN
    RAISE EXCEPTION 'the worker''s access to reputation is wrong';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.contacts', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.contacts', 'INSERT') THEN
    RAISE EXCEPTION 'the worker''s access to contacts is wrong';
  END IF;
  IF has_table_privilege('batmail_worker', 'public.sender_reputations', 'DELETE')
     OR has_table_privilege('batmail_worker', 'public.contacts', 'UPDATE,DELETE') THEN
    RAISE EXCEPTION 'the worker can remove reputation or contacts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = 'sender_reputations'
      AND grantee NOT IN ('batmail_web', 'batmail_worker')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.sender_reputations'::regclass)
  ) THEN
    RAISE EXCEPTION 'a role other than the runtime logins can read reputation';
  END IF;
  IF has_function_privilege('batmail_web', 'private.count_inbound_contact(uuid, text, text, timestamptz)', 'EXECUTE')
     OR has_function_privilege('batmail_worker', 'private.count_inbound_contact(uuid, text, text, timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'a runtime login can count contacts directly';
  END IF;
END
$$;

SELECT 'spam_validation=passed' AS validation_result;
