-- Full-text search documents, Starred, and the sent-copy thread merge.
-- - A message's search document is written as it becomes READY, from its
--   subject, sender, recipients, attachment names and body; nobody else
--   can change it, and it is cleared as the message goes to purge.
-- - A ready message's thread changes only into the thread of the sent
--   message whose delivered Message-ID its received copy carries.
-- Runs in the validation transaction, which is rolled back.

DO $$
DECLARE
  t_sent UUID := gen_random_uuid();
  t_copy UUID := gen_random_uuid();
  t_other UUID := gen_random_uuid();
  m_in UUID := gen_random_uuid();
  m_sent UUID := gen_random_uuid();
  m_copy UUID := gen_random_uuid();
  m_reply UUID := gen_random_uuid();
  t_sent2 UUID := gen_random_uuid();
  t_copy2 UUID := gen_random_uuid();
  m_sent2 UUID := gen_random_uuid();
  m_copy2 UUID := gen_random_uuid();
  document TSVECTOR;
  refused BOOLEAN;
  moved INTEGER;
BEGIN
  INSERT INTO public.threads (id) VALUES (t_sent), (t_copy), (t_other);

  -- The document is written as the message becomes READY.
  INSERT INTO public.messages (id, thread_id, direction, status, from_address, from_name, subject, text_body)
  VALUES (m_in, t_other, 'INBOUND', 'STAGING', 'anna@mail.example.net', 'Anna Lindqvist',
          'Quarterly invoice', 'Please find the reconciliation attached.');
  INSERT INTO public.message_recipients (message_id, type, address, normalized_address, display_name, ordinal)
  VALUES (m_in, 'TO', 'billing@northwind.example.com', 'billing@northwind.example.com', 'Billing Desk', 0);
  INSERT INTO public.message_attachments (message_id, filename)
  VALUES (m_in, 'statement-november.pdf');
  IF (SELECT search_document FROM public.messages WHERE id = m_in) IS NOT NULL THEN
    RAISE EXCEPTION 'a staging message has a search document';
  END IF;
  UPDATE public.messages SET status = 'READY', ready_at = CURRENT_TIMESTAMP WHERE id = m_in;
  SELECT search_document INTO document FROM public.messages WHERE id = m_in;
  IF document IS NULL
     OR NOT document @@ to_tsquery('simple', 'quarterly & invoice')
     OR NOT document @@ to_tsquery('simple', 'lindqvist')
     OR NOT document @@ to_tsquery('simple', 'anna & mail')
     OR NOT document @@ to_tsquery('simple', 'billing & desk')
     OR NOT document @@ to_tsquery('simple', 'northwind')
     OR NOT document @@ to_tsquery('simple', 'statement')
     OR NOT document @@ to_tsquery('simple', 'reconcil:*')
  THEN
    RAISE EXCEPTION 'the search document misses a part of the message: %', document;
  END IF;

  -- Nobody writes it but the trigger.
  UPDATE public.messages SET search_document = to_tsvector('simple', 'forged') WHERE id = m_in;
  IF (SELECT search_document FROM public.messages WHERE id = m_in) IS DISTINCT FROM document THEN
    RAISE EXCEPTION 'a ready message''s search document was rewritten';
  END IF;

  -- Cleared as the message goes to purge.
  UPDATE public.messages SET status = 'PURGE_PENDING', purge_requested_at = CURRENT_TIMESTAMP WHERE id = m_in;
  IF (SELECT search_document FROM public.messages WHERE id = m_in) IS NOT NULL THEN
    RAISE EXCEPTION 'a message going to purge is still searchable';
  END IF;

  -- The sent message, its received copy (which started its own
  -- thread) and a reply to the copy.
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject, rfc_message_id, delivered_rfc_message_id)
  VALUES (m_sent, t_sent, 'OUTBOUND', 'READY', CURRENT_TIMESTAMP, 'hello@search.example.com', 'Hi', '<ours@search.example.com>', '<theirs@provider.example.net>');
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject, rfc_message_id)
  VALUES (m_copy, t_copy, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'hello@search.example.com', 'Hi', '<theirs@provider.example.net>');
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject, rfc_message_id, in_reply_to)
  VALUES (m_reply, t_copy, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'anna@mail.example.net', 'Re: Hi', '<reply@mail.example.net>', '<theirs@provider.example.net>');

  -- A ready message never moves to an unrelated thread.
  refused := false;
  BEGIN
    UPDATE public.messages SET thread_id = t_other WHERE id = m_reply;
  EXCEPTION WHEN raise_exception THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a ready message moved to an unrelated thread'; END IF;

  -- Nor the sent message into the copy's thread (the link runs one way).
  refused := false;
  BEGIN
    UPDATE public.messages SET thread_id = t_copy WHERE id = m_sent;
  EXCEPTION WHEN raise_exception THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a sent message moved into its copy''s thread'; END IF;

  SELECT private.merge_sent_copy_threads(m_sent) INTO moved;
  IF moved <> 2 THEN RAISE EXCEPTION 'the merge moved % messages, expected 2', moved; END IF;
  IF (SELECT count(*) FROM public.messages WHERE id IN (m_copy, m_reply) AND thread_id = t_sent) <> 2 THEN
    RAISE EXCEPTION 'the copy''s thread did not join the sent thread';
  END IF;
  IF EXISTS (SELECT 1 FROM public.threads WHERE id = t_copy) THEN
    RAISE EXCEPTION 'the empty thread was left behind';
  END IF;
  SELECT private.merge_sent_copy_threads(m_sent) INTO moved;
  IF moved <> 0 THEN RAISE EXCEPTION 'a second merge moved messages again'; END IF;

  -- The same with the reply stored before the copy: rows can be updated
  -- in either order.
  INSERT INTO public.threads (id) VALUES (t_sent2), (t_copy2);
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject, rfc_message_id, delivered_rfc_message_id)
  VALUES (m_sent2, t_sent2, 'OUTBOUND', 'READY', CURRENT_TIMESTAMP, 'hello@search.example.com', 'Hi', '<ours2@search.example.com>', '<theirs2@provider.example.net>');
  INSERT INTO public.messages (thread_id, direction, status, ready_at, from_address, subject, rfc_message_id, in_reply_to)
  SELECT t_copy2, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'anna@mail.example.net', 'Re: Hi', '<reply2-' || g || '@mail.example.net>', '<theirs2@provider.example.net>'
  FROM generate_series(1, 5) g;
  INSERT INTO public.messages (id, thread_id, direction, status, ready_at, from_address, subject, rfc_message_id)
  VALUES (m_copy2, t_copy2, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'hello@search.example.com', 'Hi', '<theirs2@provider.example.net>');
  INSERT INTO public.messages (thread_id, direction, status, ready_at, from_address, subject, rfc_message_id, in_reply_to)
  SELECT t_copy2, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'anna@mail.example.net', 'Re: Hi', '<reply2-late-' || g || '@mail.example.net>', '<theirs2@provider.example.net>'
  FROM generate_series(1, 5) g;
  SELECT private.merge_sent_copy_threads(m_sent2) INTO moved;
  IF moved <> 11 OR EXISTS (SELECT 1 FROM public.messages WHERE thread_id = t_copy2) THEN
    RAISE EXCEPTION 'the merge depended on row order (moved %)', moved;
  END IF;

  -- Who may call it: the two runtime logins, and nobody through PUBLIC.
  IF NOT has_function_privilege('batmail_worker', 'private.merge_sent_copy_threads(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('batmail_web', 'private.merge_sent_copy_threads(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'the runtimes cannot merge a sent copy''s thread';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
    WHERE n.nspname = 'private'
      AND acl.privilege_type = 'EXECUTE'
      AND (acl.grantee = 0
           OR (p.proname <> 'merge_sent_copy_threads'
               -- The worker's cleanup of long-ended sessions (see the sessions validation).
               AND NOT (p.proname = 'delete_ended_sessions' AND acl.grantee = 'batmail_worker'::regrole)
               -- The worker's cleanup of long-finished jobs (see the worker role validation).
               AND NOT (p.proname = 'delete_finished_jobs' AND acl.grantee = 'batmail_worker'::regrole)
               AND acl.grantee IN ('batmail_web'::regrole, 'batmail_worker'::regrole)))
  ) OR has_function_privilege('batmail_web', 'private.message_search_document(uuid, text, text, text, text)', 'EXECUTE')
     OR has_function_privilege('batmail_worker', 'private.message_search_document(uuid, text, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'a mail function is callable beyond the thread merge';
  END IF;

  -- Starred is per copy, off by default.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'mailbox_items' AND column_name = 'is_starred'
      AND is_nullable = 'NO' AND column_default = 'false'
  ) THEN
    RAISE EXCEPTION 'mailbox_items.is_starred is missing or not off by default';
  END IF;

END
$$;

SELECT 'search_archive_starred_validation=passed' AS validation_result;
