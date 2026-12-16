-- SES keys in the vault, and what the worker may do with SES's notice
-- queue: read the key, record delivery events, and mark a setup's queue as
-- working. Runs after all migrations, in the validation transaction.

CREATE TEMP TABLE validation_fixture (ses_key UUID, ses_setup UUID, other_setup UUID, domain_id UUID, attempt_id UUID) ON COMMIT DROP;
GRANT SELECT ON validation_fixture TO batmail_worker;

DO $$
DECLARE
  ses UUID := gen_random_uuid();
  cf UUID := gen_random_uuid();
  ses_key UUID := gen_random_uuid();
  cf_key UUID := gen_random_uuid();
  d UUID := gen_random_uuid();
  ses_setup UUID := gen_random_uuid();
  other_setup UUID := gen_random_uuid();
  thread UUID := gen_random_uuid();
  msg UUID := gen_random_uuid();
  attempt UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.vault_items (
    id, purpose, ciphertext, nonce, auth_tag,
    wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version
  )
  SELECT item.id, item.purpose::public."VaultSecretPurpose", decode('01', 'hex'),
    decode(repeat('01', 12), 'hex'), decode(repeat('02', 16), 'hex'),
    decode(repeat('03', 32), 'hex'), decode(repeat('04', 12), 'hex'),
    decode(repeat('05', 16), 'hex'), 1
  FROM (VALUES
    (ses_key, 'PROVIDER_SES_CREDENTIAL'),
    (cf_key, 'PROVIDER_CLOUDFLARE_CREDENTIAL')
  ) AS item(id, purpose);

  INSERT INTO public.provider_connections (id, provider, name)
  VALUES (ses, 'ses', 'SES'), (cf, 'cloudflare', 'Cloudflare');
  INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id)
  VALUES (ses, ses_key), (cf, cf_key);

  -- A Cloudflare key is not an SES key.
  BEGIN
    INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id, status, retiring_at)
    VALUES (ses, cf_key, 'RETIRING', CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'A Cloudflare key was accepted for SES';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%vault purpose mismatch%' THEN RAISE; END IF;
  END;

  INSERT INTO public.domains (id, name, receiving_connection_id, sending_connection_id)
  VALUES (d, 'ses.example.com', ses, ses);
  -- A queue needs no signing secret.
  INSERT INTO public.domain_provider_setups (id, domain_id, connection_id, provider, webhook_id)
  VALUES (ses_setup, d, ses, 'ses', 'batmail-0123456789abcdef01234567'),
         (other_setup, d, cf, 'cloudflare', NULL);

  -- A sent message's delivery, for the worker to attach events to.
  INSERT INTO public.threads (id) VALUES (thread);
  INSERT INTO public.messages (id, thread_id, direction, from_address)
  VALUES (msg, thread, 'OUTBOUND', 'sender@ses.example.com');
  INSERT INTO public.delivery_attempts (id, message_id, attempt_number, provider, provider_idempotency_key, connection_id, request_hash)
  VALUES (attempt, msg, 1, 'ses', 'validation-send', ses, repeat('c', 64));

  INSERT INTO validation_fixture VALUES (ses_key, ses_setup, other_setup, d, attempt);
END
$$;

SET LOCAL ROLE batmail_worker;
DO $$
DECLARE
  f validation_fixture%ROWTYPE;
  changed INTEGER;
BEGIN
  SELECT * INTO f FROM validation_fixture;
  IF NOT EXISTS (SELECT 1 FROM public.vault_items WHERE id = f.ses_key) THEN
    RAISE EXCEPTION 'The worker cannot read the SES key';
  END IF;

  -- Delivery events arrive through the worker's queue.
  INSERT INTO public.provider_mail_events (
    domain_id, provider, provider_event_id, provider_message_id, event_type, payload_hash, occurred_at
  )
  VALUES (f.domain_id, 'ses', 'validation-event', 'validation-message', 'ses.Delivery', repeat('a', 64), CURRENT_TIMESTAMP);
  -- History is kept: never rewritten.
  BEGIN
    UPDATE public.provider_mail_events SET event_type = 'ses.Bounce' WHERE provider_event_id = 'validation-event';
    RAISE EXCEPTION 'The worker rewrote a delivery event';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.provider_mail_events WHERE provider_event_id = 'validation-event';
    RAISE EXCEPTION 'The worker deleted a delivery event';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- An unmatched event is attached to its delivery once, and only once.
  UPDATE public.provider_mail_events SET delivery_attempt_id = f.attempt_id
  WHERE provider_event_id = 'validation-event';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'The worker cannot attach an unmatched event'; END IF;
  UPDATE public.provider_mail_events SET delivery_attempt_id = f.attempt_id
  WHERE provider_event_id = 'validation-event';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'The worker re-attached a matched event'; END IF;

  -- The queue works: status and last notice only, and only on SES setups.
  UPDATE public.domain_provider_setups
  SET webhook_status = 'ENABLED', webhook_last_valid_at = CURRENT_TIMESTAMP
  WHERE id = f.ses_setup;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'The worker cannot record that the SES queue works'; END IF;
  UPDATE public.domain_provider_setups SET webhook_status = 'ENABLED' WHERE id = f.other_setup;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'The worker changed a webhook provider setup'; END IF;
  BEGIN
    UPDATE public.domain_provider_setups SET provider_state = '{}' WHERE id = f.ses_setup;
    RAISE EXCEPTION 'The worker changed setup state';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

SELECT 'ses_validation=passed';
