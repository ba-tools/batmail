DO $$
DECLARE
  selected_item UUID;
  selected_domain UUID;
  selected_account UUID;
  selected_thread UUID;
  selected_message UUID;
  original_folder "MailboxFolder";
  remaining_references INTEGER;
BEGIN
  INSERT INTO public.domains (name)
  VALUES ('trash.example.com')
  RETURNING id INTO selected_domain;

  INSERT INTO public.accounts (email_address, domain_id)
  VALUES ('reader@trash.example.com', selected_domain)
  RETURNING id INTO selected_account;

  INSERT INTO public.threads DEFAULT VALUES
  RETURNING id INTO selected_thread;

  INSERT INTO public.messages (thread_id, direction, status, ready_at, from_address, subject)
  VALUES (selected_thread, 'INBOUND', 'READY', CURRENT_TIMESTAMP, 'sender@example.net', 'Trash validation')
  RETURNING id INTO selected_message;

  original_folder := 'INBOX';
  INSERT INTO public.mailbox_items (message_id, account_id, folder)
  VALUES (selected_message, selected_account, original_folder)
  RETURNING id INTO selected_item;

  -- Only a trashed item may carry trash timestamps.
  BEGIN
    UPDATE public.mailbox_items
    SET purge_eligible_at = CURRENT_TIMESTAMP
    WHERE id = selected_item;
    RAISE EXCEPTION 'Trash invariant accepted a purge date outside Trash';
  EXCEPTION
    WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.mailbox_items
    SET folder = 'TRASH'
    WHERE id = selected_item;
    RAISE EXCEPTION 'Trash invariant accepted missing timestamps';
  EXCEPTION
    WHEN check_violation THEN NULL;
  END;

  UPDATE public.mailbox_items
  SET
    folder = 'TRASH',
    previous_folder = original_folder,
    trashed_at = CURRENT_TIMESTAMP,
    purge_eligible_at = CURRENT_TIMESTAMP + INTERVAL '30 days'
  WHERE id = selected_item;

  UPDATE public.mailbox_items
  SET
    folder = previous_folder,
    previous_folder = NULL,
    trashed_at = NULL,
    purge_eligible_at = NULL
  WHERE id = selected_item;

  IF EXISTS (
    SELECT 1
    FROM public.mailbox_items
    WHERE id = selected_item
      AND folder = 'TRASH'
  ) THEN
    RAISE EXCEPTION 'Trash restore failed';
  END IF;

  SELECT count(*) INTO remaining_references
  FROM public.mailbox_items
  WHERE message_id = selected_message
    AND purged_at IS NULL;
  IF remaining_references < 1 THEN
    RAISE EXCEPTION 'Mailbox reference counting failed';
  END IF;
END
$$;

SELECT 'trash_purge_validation=passed' AS validation_result;
