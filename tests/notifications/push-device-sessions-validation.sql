-- Push devices and the browser session that turned them on: the link, and
-- what happens when a session row goes. Runs after all migrations, in the validation transaction.

DO $$
DECLARE
  push_vault_id UUID := '01984d40-67d0-7bd1-bb56-34c1442d0012';
  owner_session UUID := '01984d40-67d0-7bd1-bb56-34c1442d0013';
  new_device UUID;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'push_devices'
      AND column_name = 'session_id' AND is_nullable = 'YES' AND data_type = 'uuid'
  ) THEN
    RAISE EXCEPTION 'push_devices.session_id is missing or not a nullable uuid';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'push_devices_session_id_fkey'
      AND conrelid = 'public.push_devices'::regclass
      AND confrelid = 'public.sessions'::regclass
      AND confdeltype = 'n'
  ) THEN
    RAISE EXCEPTION 'push_devices.session_id must reference sessions and clear itself when a session row goes';
  END IF;

  -- Ending a session is the web app's work: the worker never sees sessions.
  IF has_table_privilege('batmail_worker', 'public.sessions', 'SELECT')
    OR has_any_column_privilege('batmail_worker', 'public.sessions', 'SELECT')
  THEN
    RAISE EXCEPTION 'The worker can read sessions';
  END IF;

  INSERT INTO public.sessions (id, token_hash, access_key_fingerprint, device_label, expires_at)
  VALUES (owner_session, repeat('a', 64), repeat('b', 64), 'Chrome on macOS', now() + interval '30 days');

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

  INSERT INTO public.push_devices (name, endpoint_hash, subscription_vault_item_id, session_id)
  VALUES ('Chrome on macOS', repeat('d', 64), push_vault_id, owner_session)
  RETURNING id INTO new_device;

  BEGIN
    UPDATE public.push_devices SET session_id = '01984d40-67d0-7bd1-bb56-34c1442d0099' WHERE id = new_device;
    RAISE EXCEPTION 'A device was linked to a session that does not exist';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- A session row that goes leaves the device without a session, never
  -- blocks the delete.
  DELETE FROM public.sessions WHERE id = owner_session;
  IF (SELECT session_id FROM public.push_devices WHERE id = new_device) IS NOT NULL THEN
    RAISE EXCEPTION 'A device kept a link to a session that is gone';
  END IF;
END
$$;

SELECT 'push_device_sessions_validation=passed' AS validation_result;
