-- Push devices: grants, the vault link and its purpose, and one live entry
-- per browser. Runs after all migrations, in the validation transaction.

DO $$
DECLARE
  push_vault_id UUID := '01984d40-67d0-7bd1-bb56-34c1442d0002';
  other_vault_id UUID := '01984d40-67d0-7bd1-bb56-34c1442d0003';
  second_push_vault_id UUID := '01984d40-67d0-7bd1-bb56-34c1442d0004';
  hash TEXT := repeat('b', 64);
BEGIN
  -- Push devices are guarded by grants alone.
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.push_devices'::regclass) THEN
    RAISE EXCEPTION 'push_devices unexpectedly has row level security';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = 'push_devices'
      AND grantee NOT IN ('batmail_web', 'batmail_worker')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.push_devices'::regclass)
  ) THEN
    RAISE EXCEPTION 'A role other than the runtime logins can reach push_devices';
  END IF;
  IF has_table_privilege('batmail_web', 'public.push_devices', 'DELETE')
    OR NOT has_table_privilege('batmail_web', 'public.push_devices', 'INSERT')
    OR has_table_privilege('batmail_worker', 'public.push_devices', 'INSERT')
    OR has_table_privilege('batmail_worker', 'public.push_devices', 'DELETE')
    OR NOT has_table_privilege('batmail_worker', 'public.push_devices', 'UPDATE')
  THEN
    RAISE EXCEPTION 'push_devices grants are wrong: app inserts, nobody deletes, worker reads and updates';
  END IF;
  -- The worker may delete only push subscriptions from the vault.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'vault_items'
      AND policyname = 'batmail_worker_delete_push_subscription'
      AND cmd = 'DELETE'
      AND qual LIKE '%PUSH_SUBSCRIPTION%'
  ) OR EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'vault_items' AND cmd IN ('DELETE', 'ALL')
      AND 'batmail_worker' = ANY(roles)
      AND policyname <> 'batmail_worker_delete_push_subscription'
  ) THEN
    RAISE EXCEPTION 'The worker''s vault delete must be limited to push subscriptions';
  END IF;

  INSERT INTO public.vault_items (
  id, purpose, ciphertext, nonce, auth_tag,
  wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version
  )
  VALUES (
  push_vault_id, 'PUSH_SUBSCRIPTION',
  decode('01', 'hex'),
  decode(repeat('01', 12), 'hex'),
  decode(repeat('02', 16), 'hex'),
  decode(repeat('03', 32), 'hex'),
  decode(repeat('04', 12), 'hex'),
  decode(repeat('05', 16), 'hex'),
  1
  );

  INSERT INTO public.vault_items (
  id, purpose, ciphertext, nonce, auth_tag,
  wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version
  )
  VALUES (
  second_push_vault_id, 'PUSH_SUBSCRIPTION',
  decode('01', 'hex'),
  decode(repeat('01', 12), 'hex'),
  decode(repeat('02', 16), 'hex'),
  decode(repeat('03', 32), 'hex'),
  decode(repeat('04', 12), 'hex'),
  decode(repeat('05', 16), 'hex'),
  1
  );

  INSERT INTO public.vault_items (
  id, purpose, ciphertext, nonce, auth_tag,
  wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version
  )
  VALUES (
  other_vault_id, 'DOMAIN_RESEND_API_KEY',
  decode('01', 'hex'),
  decode(repeat('01', 12), 'hex'),
  decode(repeat('02', 16), 'hex'),
  decode(repeat('03', 32), 'hex'),
  decode(repeat('04', 12), 'hex'),
  decode(repeat('05', 16), 'hex'),
  1
  );

  INSERT INTO public.push_devices (name, endpoint_hash, subscription_vault_item_id)
  VALUES ('Safari on iPhone', hash, push_vault_id);

  BEGIN
    INSERT INTO public.push_devices (name, endpoint_hash, subscription_vault_item_id)
    VALUES ('Twice', hash, second_push_vault_id);
    RAISE EXCEPTION 'A second live entry for one browser was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.push_devices (name, endpoint_hash, subscription_vault_item_id)
    VALUES ('Wrong secret', repeat('c', 64), other_vault_id);
    RAISE EXCEPTION 'A device was linked to a secret of another kind';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Push device subscription vault purpose mismatch%' THEN RAISE; END IF;
  END;

  BEGIN
    UPDATE public.push_devices SET subscription_vault_item_id = NULL WHERE endpoint_hash = hash;
    RAISE EXCEPTION 'A live device without its subscription was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Removed: no subscription, and the same browser may register again.
  UPDATE public.push_devices SET revoked_at = now(), subscription_vault_item_id = NULL WHERE endpoint_hash = hash;
  INSERT INTO public.push_devices (name, endpoint_hash, subscription_vault_item_id)
  VALUES ('Again', hash, second_push_vault_id);
END
$$;

SELECT 'push_devices_validation=passed' AS validation_result;
