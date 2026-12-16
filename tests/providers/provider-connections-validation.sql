-- Provider connections, domain provider setups, receipts and attempts
-- tied to a connection, and recorded authentication results. Run after all
-- migrations; every fixture and probe is rolled back.

CREATE TEMP TABLE validation_fixture (
  resend_a UUID,
  resend_b UUID,
  ses UUID,
  key_a UUID,
  webhook_secret UUID,
  domain_id UUID,
  setup_id UUID
) ON COMMIT DROP;
GRANT SELECT ON validation_fixture TO batmail_worker, batmail_web;

DO $$
DECLARE
  resend_a UUID := gen_random_uuid();
  resend_b UUID := gen_random_uuid();
  ses UUID := gen_random_uuid();
  key_a UUID := gen_random_uuid();
  webhook_secret UUID := gen_random_uuid();
  d UUID := gen_random_uuid();
  setup UUID := gen_random_uuid();
  thread UUID := gen_random_uuid();
  msg UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.vault_items (
    id, purpose, ciphertext, nonce, auth_tag,
    wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag,
    key_version
  )
  VALUES
    (key_a, 'DOMAIN_RESEND_API_KEY', decode('01', 'hex'),
     decode(repeat('01', 12), 'hex'), decode(repeat('02', 16), 'hex'),
     decode(repeat('03', 32), 'hex'), decode(repeat('04', 12), 'hex'),
     decode(repeat('05', 16), 'hex'), 1),
    (webhook_secret, 'DOMAIN_RESEND_WEBHOOK_SECRET', decode('01', 'hex'),
     decode(repeat('01', 12), 'hex'), decode(repeat('02', 16), 'hex'),
     decode(repeat('03', 32), 'hex'), decode(repeat('04', 12), 'hex'),
     decode(repeat('05', 16), 'hex'), 1);

  INSERT INTO public.provider_connections (id, provider, name, is_default)
  VALUES
    (resend_a, 'resend', 'Resend A', true),
    (resend_b, 'resend', 'Resend B', false),
    (ses, 'ses', 'SES', true);

  -- One default per provider.
  BEGIN
    UPDATE public.provider_connections SET is_default = true WHERE id = resend_b;
    RAISE EXCEPTION 'A second default connection was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Names are unique among live connections, ignoring case.
  BEGIN
    INSERT INTO public.provider_connections (provider, name)
    VALUES ('cloudflare', 'resend a');
    RAISE EXCEPTION 'A duplicate connection name was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.provider_connections (provider, name)
    VALUES ('mailgun', 'unknown');
    RAISE EXCEPTION 'An unknown provider was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.provider_connections (provider, name, capabilities)
    VALUES ('cloudflare', 'bad capability', ARRAY['everything']);
    RAISE EXCEPTION 'An unknown capability was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id)
  VALUES (resend_a, key_a);

  -- What is shown of a key is filled in once, and never changes.
  UPDATE public.provider_connection_credentials SET key_hint = 're_AbC1…x9Zk' WHERE connection_id = resend_a;
  BEGIN
    UPDATE public.provider_connection_credentials SET key_hint = 're_Other' WHERE connection_id = resend_a;
    RAISE EXCEPTION 'A key hint was changed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%identity is immutable%' THEN RAISE; END IF;
  END;

  -- A Resend key must be stored as one.
  BEGIN
    INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id, status, retiring_at)
    VALUES (resend_b, webhook_secret, 'RETIRING', CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'A webhook secret was accepted as a connection key';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%vault purpose mismatch%' THEN RAISE; END IF;
  END;

  -- Receiving and sending through one provider share one connection.
  BEGIN
    INSERT INTO public.domains (name, receiving_connection_id, sending_connection_id)
    VALUES ('two-resend.example.com', resend_a, resend_b);
    RAISE EXCEPTION 'Two connections of one provider were accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%two connections of one provider%' THEN RAISE; END IF;
  END;

  -- Mixed providers are fine.
  INSERT INTO public.domains (id, name, receiving_connection_id, sending_connection_id)
  VALUES (d, 'mixed.example.com', resend_a, ses);

  -- The setup's provider is its connection's provider.
  BEGIN
    INSERT INTO public.domain_provider_setups (domain_id, connection_id, provider)
    VALUES (d, ses, 'resend');
    RAISE EXCEPTION 'A setup with the wrong provider was accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  INSERT INTO public.domain_provider_setups (
    id, domain_id, connection_id, provider, provider_domain_id,
    webhook_id, webhook_secret_vault_item_id
  )
  VALUES (setup, d, resend_a, 'resend', 'validation-provider-domain', 'validation-webhook', webhook_secret);

  BEGIN
    INSERT INTO public.domain_provider_setups (domain_id, connection_id, provider)
    VALUES (d, resend_a, 'resend');
    RAISE EXCEPTION 'A second Resend setup for one domain was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.domain_provider_setups SET webhook_secret_vault_item_id = key_a WHERE id = setup;
    RAISE EXCEPTION 'An API key was accepted as a webhook secret';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%webhook vault purpose mismatch%' THEN RAISE; END IF;
  END;

  INSERT INTO public.domain_dns_records (
    domain_id, setup_id, provider_record, name, type, value, checked_at
  )
  VALUES (d, setup, 'MX', '@', 'MX', 'inbound.example.com', CURRENT_TIMESTAMP);

  -- A connection in use can't be removed; a removed one stays removed and
  -- can't be picked.
  BEGIN
    UPDATE public.provider_connections
    SET status = 'REMOVED', removed_at = CURRENT_TIMESTAMP, is_default = false
    WHERE id = resend_a;
    RAISE EXCEPTION 'A connection in use was removed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%used by a domain%' THEN RAISE; END IF;
  END;

  UPDATE public.provider_connections
  SET status = 'REMOVED', removed_at = CURRENT_TIMESTAMP
  WHERE id = resend_b;

  BEGIN
    UPDATE public.provider_connections
    SET status = 'ACTIVE', removed_at = NULL
    WHERE id = resend_b;
    RAISE EXCEPTION 'A removed connection came back';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%stays removed%' THEN RAISE; END IF;
  END;

  BEGIN
    UPDATE public.domains SET receiving_connection_id = resend_b WHERE id = d;
    RAISE EXCEPTION 'A removed connection was picked';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%not active%' THEN RAISE; END IF;
  END;

  BEGIN
    UPDATE public.provider_connections SET provider = 'cloudflare' WHERE id = ses;
    RAISE EXCEPTION 'A connection changed provider';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%identity is immutable%' THEN RAISE; END IF;
  END;

  -- Authentication results: known values only, and only with a source.
  INSERT INTO public.threads (id) VALUES (thread);
  BEGIN
    INSERT INTO public.messages (thread_id, direction, from_address, spf_result)
    VALUES (thread, 'INBOUND', 'a@example.com', 'pass');
    RAISE EXCEPTION 'A result without a source was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.messages (thread_id, direction, from_address, dkim_result, auth_results_source)
    VALUES (thread, 'INBOUND', 'a@example.com', 'great', 'header');
    RAISE EXCEPTION 'An unknown result was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO public.messages (
    id, thread_id, direction, from_address,
    spf_result, dkim_result, dmarc_result, auth_results_source
  )
  VALUES (msg, thread, 'INBOUND', 'a@example.com', 'pass', 'pass', 'fail', 'header');

  -- They are part of the frozen content.
  BEGIN
    UPDATE public.messages SET dmarc_result = 'pass' WHERE id = msg;
    RAISE EXCEPTION 'A recorded result was changed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%Message content is immutable%' THEN RAISE; END IF;
  END;

  INSERT INTO public.message_attachments (message_id, filename, part_ordinal)
  VALUES (msg, 'one.pdf', 0);
  BEGIN
    INSERT INTO public.message_attachments (message_id, filename, part_ordinal)
    VALUES (msg, 'again.pdf', 0);
    RAISE EXCEPTION 'Two attachments claimed one part';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- A receipt names the connection that announced it.
  BEGIN
    INSERT INTO public.inbound_receipts (domain_id, provider_email_id, source, status)
    VALUES (d, 'validation-no-connection', 'webhook', 'pending');
    RAISE EXCEPTION 'A receipt without a connection was accepted';
  EXCEPTION WHEN not_null_violation THEN NULL;
  END;

  INSERT INTO validation_fixture VALUES (resend_a, resend_b, ses, key_a, webhook_secret, d, setup);
END
$$;

-- The worker reads connections, keys and setups, and changes none of them
-- but the state of a DNS check.
SET LOCAL ROLE batmail_worker;
DO $$
DECLARE
  f validation_fixture%ROWTYPE;
  changed INTEGER;
BEGIN
  SELECT * INTO f FROM validation_fixture;
  IF NOT EXISTS (SELECT 1 FROM public.provider_connections WHERE id = f.resend_a)
    OR NOT EXISTS (SELECT 1 FROM public.provider_connection_credentials WHERE connection_id = f.resend_a)
    OR NOT EXISTS (SELECT 1 FROM public.domain_provider_setups WHERE id = f.setup_id)
    OR NOT EXISTS (SELECT 1 FROM public.vault_items WHERE id = f.key_a)
  THEN
    RAISE EXCEPTION 'The worker cannot read what it sends and receives with';
  END IF;
  -- Webhook secrets are verified by the web, never read by the worker.
  IF EXISTS (SELECT 1 FROM public.vault_items WHERE id = f.webhook_secret) THEN
    RAISE EXCEPTION 'The worker can read a webhook signing secret';
  END IF;
  BEGIN
    UPDATE public.provider_connections SET name = 'worker' WHERE id = f.resend_a;
    RAISE EXCEPTION 'The worker changed a connection';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id)
    VALUES (f.ses, f.key_a);
    RAISE EXCEPTION 'The worker added a key';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- the worker may mark only an SES setup's notice queue as working
  -- (tests/providers/ses-validation.sql); this setup is Resend's.
  UPDATE public.domain_provider_setups SET webhook_status = 'ENABLED' WHERE id = f.setup_id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'The worker changed a setup'; END IF;
  -- It records a DNS check only once the owner started one; this domain has
  -- none.
  UPDATE public.domain_provider_setups SET verification_status = 'VERIFIED' WHERE id = f.setup_id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'The worker changed a setup that is not being verified'; END IF;
  BEGIN
    UPDATE public.domain_provider_setups SET sending_enabled = true WHERE id = f.setup_id;
    RAISE EXCEPTION 'The worker changed what a setup does';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.domains SET receiving_connection_id = NULL WHERE id = f.domain_id;
    RAISE EXCEPTION 'The worker changed a domain';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.domain_dns_records SET value = 'other' WHERE domain_id = f.domain_id;
    RAISE EXCEPTION 'The worker changed a DNS record';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

-- While its records are being checked, the answer is recorded, once.
UPDATE public.domain_provider_setups SET verification_status = 'NOT_STARTED'
WHERE id = (SELECT setup_id FROM validation_fixture);
UPDATE public.domains SET dns_check_started_at = now()
WHERE id = (SELECT domain_id FROM validation_fixture);
SET LOCAL ROLE batmail_worker;
DO $$
DECLARE
  f validation_fixture%ROWTYPE;
  changed INTEGER;
BEGIN
  SELECT * INTO f FROM validation_fixture;
  UPDATE public.domain_provider_setups SET verification_status = 'VERIFIED' WHERE id = f.setup_id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'The worker cannot record a DNS check'; END IF;
  UPDATE public.domain_provider_setups SET verification_status = 'FAILED' WHERE id = f.setup_id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 0 THEN RAISE EXCEPTION 'The worker changed a verified setup'; END IF;
END
$$;
RESET ROLE;

-- The web never deletes connections or key history.
SET LOCAL ROLE batmail_web;
DO $$
DECLARE
  f validation_fixture%ROWTYPE;
BEGIN
  SELECT * INTO f FROM validation_fixture;
  BEGIN
    DELETE FROM public.provider_connections WHERE id = f.ses;
    RAISE EXCEPTION 'The web deleted a connection';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.provider_connection_credentials WHERE connection_id = f.resend_a;
    RAISE EXCEPTION 'The web deleted key history';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

SELECT 'provider_connections_validation=passed';
