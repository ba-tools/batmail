-- Cloudflare keys and relay secrets in the vault, setup state, and
-- what the worker may read. Runs after all migrations, in the validation transaction.

CREATE TEMP TABLE validation_fixture (cf_key UUID, relay_secret UUID, setup_id UUID) ON COMMIT DROP;
GRANT SELECT ON validation_fixture TO batmail_worker;

DO $$
DECLARE
  cf UUID := gen_random_uuid();
  cf_key UUID := gen_random_uuid();
  relay_secret UUID := gen_random_uuid();
  resend_key UUID := gen_random_uuid();
  d UUID := gen_random_uuid();
  setup UUID := gen_random_uuid();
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
    (cf_key, 'PROVIDER_CLOUDFLARE_CREDENTIAL'),
    (relay_secret, 'DOMAIN_RELAY_SIGNING_SECRET'),
    (resend_key, 'DOMAIN_RESEND_API_KEY')
  ) AS item(id, purpose);

  INSERT INTO public.provider_connections (id, provider, name)
  VALUES (cf, 'cloudflare', 'Cloudflare');
  INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id)
  VALUES (cf, cf_key);

  -- A Resend key is not a Cloudflare key.
  BEGIN
    INSERT INTO public.provider_connection_credentials (connection_id, vault_item_id, status, retiring_at)
    VALUES (cf, resend_key, 'RETIRING', CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'A Resend key was accepted for Cloudflare';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%vault purpose mismatch%' THEN RAISE; END IF;
  END;

  INSERT INTO public.domains (id, name, receiving_connection_id)
  VALUES (d, 'cloudflare.example.com', cf);
  INSERT INTO public.domain_provider_setups (
    id, domain_id, connection_id, provider, webhook_secret_vault_item_id, provider_state
  )
  VALUES (setup, d, cf, 'cloudflare', relay_secret, '{"zoneId": "abc", "keepReceiving": true}');

  -- A relay secret must be one; a Cloudflare key is not.
  BEGIN
    UPDATE public.domain_provider_setups SET webhook_secret_vault_item_id = cf_key WHERE id = setup;
    RAISE EXCEPTION 'A Cloudflare key was accepted as a relay secret';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%webhook vault purpose mismatch%' THEN RAISE; END IF;
  END;

  -- Provider state is an object of ids, never anything else.
  BEGIN
    UPDATE public.domain_provider_setups SET provider_state = '["not", "an", "object"]' WHERE id = setup;
    RAISE EXCEPTION 'Provider state that is not an object was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  IF to_regclass('public.idx_storage_objects_raw_checksum') IS NULL THEN
    RAISE EXCEPTION 'Identical originals cannot be found by checksum';
  END IF;

  -- a connection a domain moved away from is in use while the old
  -- setup still sends, receives or drains for a switch.
  DECLARE
    old_cf UUID := gen_random_uuid();
    old_setup UUID := gen_random_uuid();
    d2 UUID := gen_random_uuid();
  BEGIN
    INSERT INTO public.provider_connections (id, provider, name)
    VALUES (old_cf, 'cloudflare', 'Old Cloudflare');
    INSERT INTO public.domains (id, name) VALUES (d2, 'moved.example.com');
    INSERT INTO public.domain_provider_setups (id, domain_id, connection_id, provider, provider_state)
    VALUES (old_setup, d2, old_cf, 'cloudflare', '{"keepSending": true}');
    BEGIN
      UPDATE public.provider_connections SET status = 'REMOVED', removed_at = CURRENT_TIMESTAMP WHERE id = old_cf;
      RAISE EXCEPTION 'A connection still sending for a switch was removed';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE '%used by a domain%' THEN RAISE; END IF;
    END;
    UPDATE public.domain_provider_setups
    SET provider_state = jsonb_build_object('drainUntil', to_char(CURRENT_TIMESTAMP + INTERVAL '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    WHERE id = old_setup;
    BEGIN
      UPDATE public.provider_connections SET status = 'REMOVED', removed_at = CURRENT_TIMESTAMP WHERE id = old_cf;
      RAISE EXCEPTION 'A connection still draining was removed';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM NOT LIKE '%used by a domain%' THEN RAISE; END IF;
    END;
    UPDATE public.domain_provider_setups
    SET provider_state = jsonb_build_object('drainUntil', to_char(CURRENT_TIMESTAMP - INTERVAL '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
    WHERE id = old_setup;
    -- Drained: it may go.
    UPDATE public.provider_connections SET status = 'REMOVED', removed_at = CURRENT_TIMESTAMP WHERE id = old_cf;
  END;

  INSERT INTO validation_fixture VALUES (cf_key, relay_secret, setup);
END
$$;

-- The worker reads the Cloudflare key (drop box, sending) but never a
-- relay's signing secret: notices are verified by the web.
SET LOCAL ROLE batmail_worker;
DO $$
DECLARE
  f validation_fixture%ROWTYPE;
BEGIN
  SELECT * INTO f FROM validation_fixture;
  IF NOT EXISTS (SELECT 1 FROM public.vault_items WHERE id = f.cf_key) THEN
    RAISE EXCEPTION 'The worker cannot read the Cloudflare key';
  END IF;
  IF EXISTS (SELECT 1 FROM public.vault_items WHERE id = f.relay_secret) THEN
    RAISE EXCEPTION 'The worker can read a relay signing secret';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.domain_provider_setups WHERE id = f.setup_id AND provider_state ? 'keepReceiving') THEN
    RAISE EXCEPTION 'The worker cannot read setup state';
  END IF;
END
$$;
RESET ROLE;

SELECT 'cloudflare_validation=passed';
