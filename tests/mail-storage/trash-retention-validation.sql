-- Trash retention: the policy table holds one row with an allowed number of
-- days or none; the web login sets it, the worker only reads it; and the
-- worker login can carry out a purge of a sent message's last Trash copy,
-- erasing the draft it was sent from, with nothing more than its grants.
DO $$
DECLARE
  selected_domain UUID;
  selected_account UUID;
  selected_thread UUID;
  selected_message UUID;
  selected_item UUID;
  selected_draft UUID;
  purged_count INTEGER;
BEGIN
  -- Allowed values only, and one row at most.
  BEGIN
    INSERT INTO public.mail_retention_policies (id, trash_retention_days) VALUES (1, 45);
    RAISE EXCEPTION 'Retention accepted a number of days it does not offer';
  EXCEPTION
    WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.mail_retention_policies (id, trash_retention_days) VALUES (2, 30);
    RAISE EXCEPTION 'Retention accepted a second policy';
  EXCEPTION
    WHEN check_violation THEN NULL;
  END;

  -- The web login sets the policy; the worker can't.
  SET LOCAL ROLE batmail_web;
  INSERT INTO public.mail_retention_policies (id, trash_retention_days) VALUES (1, 30);
  UPDATE public.mail_retention_policies SET trash_retention_days = 60 WHERE id = 1;
  RESET ROLE;

  SET LOCAL ROLE batmail_worker;
  BEGIN
    UPDATE public.mail_retention_policies SET trash_retention_days = NULL WHERE id = 1;
    RAISE EXCEPTION 'The worker changed the retention policy';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT trash_retention_days FROM public.mail_retention_policies WHERE id = 1) IS DISTINCT FROM 60 THEN
    RAISE EXCEPTION 'The worker cannot read the retention policy';
  END IF;
  RESET ROLE;

  -- A sent message whose only copy has been in Trash for a long time.
  INSERT INTO public.domains (name) VALUES ('retention.example.com') RETURNING id INTO selected_domain;
  INSERT INTO public.accounts (email_address, domain_id)
  VALUES ('writer@retention.example.com', selected_domain)
  RETURNING id INTO selected_account;
  INSERT INTO public.threads DEFAULT VALUES RETURNING id INTO selected_thread;
  INSERT INTO public.messages (thread_id, direction, status, ready_at, from_address, subject, sending_account_id)
  VALUES (selected_thread, 'OUTBOUND', 'READY', CURRENT_TIMESTAMP, 'writer@retention.example.com', 'Old news', selected_account)
  RETURNING id INTO selected_message;
  INSERT INTO public.mailbox_items (message_id, account_id, folder, previous_folder, trashed_at, purge_eligible_at)
  VALUES (selected_message, selected_account, 'TRASH', 'SENT', CURRENT_TIMESTAMP - INTERVAL '90 days', CURRENT_TIMESTAMP - INTERVAL '60 days')
  RETURNING id INTO selected_item;
  INSERT INTO public.drafts (account_id, status, subject, text_body, queued_message_id)
  VALUES (selected_account, 'SENT', 'Old news', 'The words', selected_message)
  RETURNING id INTO selected_draft;
  INSERT INTO public.draft_recipients (draft_id, type, address, normalized_address, ordinal)
  VALUES (selected_draft, 'TO', 'ada@example.net', 'ada@example.net', 0);

  -- What the worker's purge does, as the worker.
  SET LOCAL ROLE batmail_worker;
  WITH due AS (
    SELECT id FROM public.mailbox_items
    WHERE folder = 'TRASH' AND purged_at IS NULL
      AND trashed_at <= CURRENT_TIMESTAMP - INTERVAL '60 days'
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.mailbox_items AS item SET purged_at = CURRENT_TIMESTAMP
  FROM due WHERE item.id = due.id;
  GET DIAGNOSTICS purged_count = ROW_COUNT;
  IF purged_count <> 1 THEN
    RAISE EXCEPTION 'The worker could not purge the expired Trash copy';
  END IF;
  UPDATE public.messages SET status = 'PURGE_PENDING', purge_requested_at = CURRENT_TIMESTAMP
  WHERE id = selected_message;
  DELETE FROM public.draft_recipients WHERE draft_id = selected_draft;
  UPDATE public.drafts
  SET subject = NULL, text_body = NULL, html_body = NULL, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
  WHERE id = selected_draft;
  -- Nothing else about a draft is the worker's to change.
  BEGIN
    UPDATE public.drafts SET status = 'ACTIVE' WHERE id = selected_draft;
    RAISE EXCEPTION 'The worker changed a draft beyond erasing its words';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.draft_recipients (draft_id, type, address, normalized_address, ordinal)
    VALUES (selected_draft, 'TO', 'eve@example.net', 'eve@example.net', 0);
    RAISE EXCEPTION 'The worker added a draft recipient';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO public.jobs (queue, type, payload, correlation_id, idempotency_key)
  VALUES ('maintenance', 'mail.purge_message_storage', jsonb_build_object('messageId', selected_message),
          gen_random_uuid(), 'purge:' || selected_message);
  RESET ROLE;

  IF EXISTS (SELECT 1 FROM public.draft_recipients WHERE draft_id = selected_draft)
    OR EXISTS (SELECT 1 FROM public.drafts WHERE id = selected_draft AND (subject IS NOT NULL OR text_body IS NOT NULL))
  THEN
    RAISE EXCEPTION 'The purged message''s draft kept its words';
  END IF;
END
$$;

SELECT 'trash_retention_validation=passed' AS result;
