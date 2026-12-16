-- The purge job runs as the worker. Its last step
-- erases a purged message's content: it empties the message row, deletes
-- the recipients and blanks the attachment names. This runs those statements
-- as the worker login. Runs in the validation transaction, which is rolled back.

DO $$
DECLARE
  selected_thread UUID := gen_random_uuid();
  purging_message UUID := gen_random_uuid();
  ready_message UUID := gen_random_uuid();
  left_over INTEGER;
BEGIN
  INSERT INTO public.threads (id) VALUES (selected_thread);
  INSERT INTO public.messages (id, thread_id, direction, from_address, subject, text_body)
  VALUES
    (purging_message, selected_thread, 'INBOUND', 'ada@example.net', 'Private', 'Words'),
    (ready_message, selected_thread, 'INBOUND', 'bob@example.net', 'Kept', 'Kept words');
  INSERT INTO public.message_recipients (message_id, type, address, normalized_address)
  VALUES
    (purging_message, 'TO', 'hello@example.org', 'hello@example.org'),
    (ready_message, 'TO', 'hello@example.org', 'hello@example.org');
  INSERT INTO public.message_attachments (message_id, filename, declared_content_type)
  VALUES (purging_message, 'plan.pdf', 'application/pdf');
  UPDATE public.messages SET status = 'READY', ready_at = CURRENT_TIMESTAMP WHERE id = ready_message;
  UPDATE public.messages
  SET status = 'PURGE_PENDING', purge_requested_at = CURRENT_TIMESTAMP
  WHERE id = purging_message;

  SET LOCAL ROLE batmail_worker;

  UPDATE public.messages
  SET status = 'PURGED', purged_at = CURRENT_TIMESTAMP, subject = NULL, text_body = NULL,
      headers = NULL, from_name = NULL, from_address = ''
  WHERE id = purging_message;
  DELETE FROM public.message_recipients
  WHERE message_id = purging_message;
  UPDATE public.message_attachments
  SET filename = 'attachment', content_id = NULL, declared_content_type = NULL, detected_content_type = NULL
  WHERE message_id = purging_message;

  -- A message that isn't purged keeps its recipients, worker or not.
  BEGIN
    DELETE FROM public.message_recipients
    WHERE message_id = ready_message;
    RAISE EXCEPTION 'worker deleted a live message''s recipients';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'worker deleted a live message''s recipients' THEN RAISE; END IF;
  END;

  RESET ROLE;

  SELECT count(*) INTO left_over
  FROM public.message_recipients WHERE message_id = purging_message;
  IF left_over <> 0 THEN
    RAISE EXCEPTION 'worker purge left recipients';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.messages
    WHERE id = purging_message AND status = 'PURGED' AND subject IS NULL AND text_body IS NULL AND from_address = ''
  ) THEN
    RAISE EXCEPTION 'worker purge did not erase the message';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.message_attachments
    WHERE message_id = purging_message AND filename <> 'attachment'
  ) THEN
    RAISE EXCEPTION 'worker purge left an attachment name';
  END IF;
  IF (SELECT count(*) FROM public.message_recipients WHERE message_id = ready_message) <> 1 THEN
    RAISE EXCEPTION 'live message lost its recipients';
  END IF;
END
$$;

SELECT 'domain_removal_validation=passed' AS validation_result;
