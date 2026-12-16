-- Provider connections and their credentials: one active credential, vault
-- purpose checks, the credential lifecycle, and who may change them.
-- Runs after all migrations, in the validation transaction.

DO $$
DECLARE
  test_connection_id UUID := gen_random_uuid();
  key_vault_id UUID := gen_random_uuid();
  webhook_secret_vault_id UUID := gen_random_uuid();
  active_credential_id UUID := gen_random_uuid();
  outside_grant_count INTEGER;
BEGIN
  -- Domain setups carry row-level security (the worker reads them and
  -- records notices); the connection and credential tables are guarded by
  -- grants alone.
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.domain_provider_setups'::regclass)
    OR EXISTS (
      SELECT 1 FROM pg_class
      WHERE oid IN (
        'public.domain_dns_records'::regclass,
        'public.provider_connections'::regclass,
        'public.provider_connection_credentials'::regclass
      )
        AND relrowsecurity
    )
  THEN
    RAISE EXCEPTION 'Row-level security on domain tables is not as intended';
  END IF;

  SELECT count(*)
  INTO outside_grant_count
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name IN (
      'domain_dns_records',
      'provider_connections',
      'provider_connection_credentials',
      'domain_provider_setups'
    )
    AND grantee NOT IN ('batmail_web', 'batmail_worker')
    AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.provider_connections'::regclass);

  IF outside_grant_count <> 0 THEN
    RAISE EXCEPTION 'A role other than the runtime logins received domain-control access';
  END IF;

  -- Connections and credential history are never deleted; the worker only
  -- reads them.
  IF has_table_privilege('batmail_web', 'public.provider_connections', 'DELETE')
    OR has_table_privilege('batmail_web', 'public.provider_connection_credentials', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.provider_connections', 'INSERT,UPDATE,DELETE')
    OR has_table_privilege('batmail_worker', 'public.provider_connection_credentials', 'INSERT,UPDATE,DELETE')
    OR has_table_privilege('batmail_worker', 'public.domain_dns_records', 'INSERT,UPDATE,DELETE')
  THEN
    RAISE EXCEPTION 'A runtime login can rewrite provider connections or credentials';
  END IF;

  INSERT INTO public.vault_items (
    id,
    purpose,
    ciphertext,
    nonce,
    auth_tag,
    wrapped_data_key,
    wrapped_data_key_nonce,
    wrapped_data_key_auth_tag,
    key_version
  )
  VALUES
    (
      key_vault_id,
      'DOMAIN_RESEND_API_KEY',
      decode('01', 'hex'),
      decode(repeat('01', 12), 'hex'),
      decode(repeat('02', 16), 'hex'),
      decode(repeat('03', 32), 'hex'),
      decode(repeat('04', 12), 'hex'),
      decode(repeat('05', 16), 'hex'),
      1
    ),
    (
      webhook_secret_vault_id,
      'DOMAIN_RESEND_WEBHOOK_SECRET',
      decode('01', 'hex'),
      decode(repeat('01', 12), 'hex'),
      decode(repeat('02', 16), 'hex'),
      decode(repeat('03', 32), 'hex'),
      decode(repeat('04', 12), 'hex'),
      decode(repeat('05', 16), 'hex'),
      1
    );

  INSERT INTO public.provider_connections (
    id,
    provider,
    name
  )
  VALUES (
    test_connection_id,
    'resend',
    'validation'
  );

  INSERT INTO public.provider_connection_credentials (
    id,
    connection_id,
    vault_item_id,
    status,
    verified_at
  )
  VALUES (
    active_credential_id,
    test_connection_id,
    key_vault_id,
    'ACTIVE',
    CURRENT_TIMESTAMP
  );

  BEGIN
    INSERT INTO public.provider_connection_credentials (
      connection_id,
      vault_item_id,
      status
    )
    VALUES (
      test_connection_id,
      key_vault_id,
      'ACTIVE'
    );
    RAISE EXCEPTION 'A second active credential was accepted';
  EXCEPTION
    WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.provider_connection_credentials (
      connection_id,
      vault_item_id,
      status
    )
    VALUES (
      test_connection_id,
      webhook_secret_vault_id,
      'RETIRING'
    );
    RAISE EXCEPTION 'A webhook secret was accepted as a domain key';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM NOT LIKE '%vault purpose mismatch%' THEN
        RAISE;
      END IF;
  END;

  BEGIN
    UPDATE public.provider_connection_credentials
    SET
      status = 'RETIRED',
      vault_item_id = NULL,
      retired_at = CURRENT_TIMESTAMP
    WHERE id = active_credential_id;
    RAISE EXCEPTION 'An invalid direct ACTIVE-to-RETIRED transition passed';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM NOT LIKE '%Invalid provider credential transition%' THEN
        RAISE;
      END IF;
  END;

  BEGIN
    DELETE FROM public.provider_connection_credentials
    WHERE id = active_credential_id;
    RAISE EXCEPTION 'Credential history was deleted';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM NOT LIKE '%history is retained%' THEN
        RAISE;
      END IF;
  END;
END
$$;

SELECT 'domain_control_validation=passed';
