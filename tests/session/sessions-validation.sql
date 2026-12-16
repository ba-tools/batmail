-- Sign-in sessions: the hash and fingerprint shapes, a session's lifetime,
-- one row per token, and who may reach the table. Also proves nothing in
-- the public schema is granted to PUBLIC and that neither runtime login can
-- read the migration history. Runs after all migrations, in the validation
-- transaction, which is rolled back.

DO $$
DECLARE
  good_hash TEXT := repeat('a1', 32);
  good_fingerprint TEXT := repeat('0f', 32);
  bad TEXT;
  refused BOOLEAN;
BEGIN
  INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
  VALUES (good_hash, good_fingerprint, 'Laptop', CURRENT_TIMESTAMP + INTERVAL '30 days');

  -- The token hash and the access key fingerprint are 64 lower-case hex
  -- characters and nothing else.
  FOREACH bad IN ARRAY ARRAY[
    upper(repeat('ab', 32)),
    repeat('a', 63),
    repeat('g', 64),
    repeat('a', 62) || ' a',
    ''
  ] LOOP
    refused := false;
    BEGIN
      INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
      VALUES (bad, good_fingerprint, 'Bad hash', CURRENT_TIMESTAMP + INTERVAL '1 day');
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'a malformed token hash was accepted: "%"', bad; END IF;

    refused := false;
    BEGIN
      INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
      VALUES (repeat('c', 64), bad, 'Bad fingerprint', CURRENT_TIMESTAMP + INTERVAL '1 day');
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'a malformed access key fingerprint was accepted: "%"', bad; END IF;
  END LOOP;

  -- A value longer than 64 characters is refused outright.
  refused := false;
  BEGIN
    INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
    VALUES (repeat('a', 65), good_fingerprint, 'Too long', CURRENT_TIMESTAMP + INTERVAL '1 day');
  EXCEPTION WHEN check_violation OR string_data_right_truncation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a 65-character token hash was accepted'; END IF;

  -- A session ends after it starts.
  refused := false;
  BEGIN
    INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, created_at, expires_at)
    VALUES (repeat('d', 64), good_fingerprint, 'Same instant', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a session that expires as it starts was accepted'; END IF;

  refused := false;
  BEGIN
    INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, created_at, expires_at)
    VALUES (repeat('d', 64), good_fingerprint, 'Backwards', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a session that expires before it starts was accepted'; END IF;

  refused := false;
  BEGIN
    UPDATE public.sessions SET expires_at = created_at - INTERVAL '1 second' WHERE token_hash = good_hash;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a session''s expiry was moved before its start'; END IF;

  -- One row per token.
  refused := false;
  BEGIN
    INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
    VALUES (good_hash, repeat('1', 64), 'Twice', CURRENT_TIMESTAMP + INTERVAL '1 day');
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'two sessions shared one token hash'; END IF;

  -- Device labels are short.
  refused := false;
  BEGIN
    INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
    VALUES (repeat('e', 64), good_fingerprint, repeat('x', 81), CURRENT_TIMESTAMP + INTERVAL '1 day');
  EXCEPTION WHEN string_data_right_truncation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an overlong device label was accepted'; END IF;

  -- Grants: the web selects, inserts and updates, and never deletes; the
  -- worker has nothing at all.
  IF NOT has_table_privilege('batmail_web', 'public.sessions', 'SELECT')
     OR NOT has_table_privilege('batmail_web', 'public.sessions', 'INSERT')
     OR NOT has_table_privilege('batmail_web', 'public.sessions', 'UPDATE')
     OR has_table_privilege('batmail_web', 'public.sessions', 'DELETE')
     OR has_table_privilege('batmail_web', 'public.sessions', 'TRUNCATE')
     OR has_table_privilege('batmail_web', 'public.sessions', 'REFERENCES')
     OR has_table_privilege('batmail_web', 'public.sessions', 'TRIGGER')
  THEN
    RAISE EXCEPTION 'the web login''s session grants are not SELECT, INSERT, UPDATE';
  END IF;
  IF has_table_privilege('batmail_worker', 'public.sessions', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.sessions', 'INSERT')
     OR has_table_privilege('batmail_worker', 'public.sessions', 'UPDATE')
     OR has_table_privilege('batmail_worker', 'public.sessions', 'DELETE')
     OR has_table_privilege('batmail_worker', 'public.sessions', 'TRUNCATE')
     OR has_table_privilege('batmail_worker', 'public.sessions', 'REFERENCES')
     OR has_table_privilege('batmail_worker', 'public.sessions', 'TRIGGER')
     OR has_any_column_privilege('batmail_worker', 'public.sessions', 'SELECT, INSERT, UPDATE, REFERENCES')
  THEN
    RAISE EXCEPTION 'the worker has a privilege on sessions';
  END IF;

  -- Nothing in the public schema is granted to PUBLIC, and PUBLIC cannot
  -- create objects there.
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) AS acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'v', 'm', 'S', 'f', 'p')
      AND acl.grantee = 0
  ) OR EXISTS (
    SELECT 1
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
    WHERE n.nspname = 'public'
      AND a.attacl IS NOT NULL
      AND acl.grantee = 0
  ) OR has_schema_privilege('public', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'something in the public schema is granted to PUBLIC';
  END IF;

  -- The migration history belongs to the migration login alone.
  IF has_table_privilege('batmail_web', 'public._prisma_migrations', 'SELECT')
     OR has_table_privilege('batmail_web', 'public._prisma_migrations', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_any_column_privilege('batmail_web', 'public._prisma_migrations', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public._prisma_migrations', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public._prisma_migrations', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_any_column_privilege('batmail_worker', 'public._prisma_migrations', 'SELECT')
  THEN
    RAISE EXCEPTION 'a runtime login can reach the migration history';
  END IF;
END
$$;

-- The web login, acting: it records, reads and revokes a session, and
-- cannot delete one or read the migration history.
SET LOCAL ROLE batmail_web;

DO $$
DECLARE
  session_id UUID;
  changed INTEGER;
BEGIN
  INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
  VALUES (repeat('7', 64), repeat('8', 64), 'Phone', CURRENT_TIMESTAMP + INTERVAL '30 days')
  RETURNING id INTO session_id;

  UPDATE public.sessions
  SET last_seen_at = CURRENT_TIMESTAMP, revoked_at = CURRENT_TIMESTAMP
  WHERE id = session_id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'the web login could not revoke a session'; END IF;

  IF NOT EXISTS (SELECT 1 FROM public.sessions WHERE id = session_id AND revoked_at IS NOT NULL) THEN
    RAISE EXCEPTION 'the web login could not read a session back';
  END IF;

  BEGIN
    DELETE FROM public.sessions WHERE id = session_id;
    RAISE EXCEPTION 'the web login deleted a session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM public._prisma_migrations;
    RAISE EXCEPTION 'the web login read the migration history';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

-- The worker, acting: sessions and the migration history are closed to it.
SET LOCAL ROLE batmail_worker;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.sessions;
    RAISE EXCEPTION 'the worker read sessions';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, expires_at)
    VALUES (repeat('9', 64), repeat('9', 64), 'Worker', CURRENT_TIMESTAMP + INTERVAL '1 day');
    RAISE EXCEPTION 'the worker created a session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM public._prisma_migrations;
    RAISE EXCEPTION 'the worker read the migration history';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

-- Sessions that ended over 30 days ago are deleted by the worker's cleanup,
-- through the one function it may call; live and recently ended sessions
-- stay, and the web login cannot call it.
DO $$
BEGIN
  INSERT INTO public.sessions (token_hash, access_key_fingerprint, device_label, created_at, expires_at, revoked_at)
  VALUES
    (repeat('a2', 32), repeat('0f', 32), 'Live', CURRENT_TIMESTAMP - INTERVAL '2 days', CURRENT_TIMESTAMP + INTERVAL '28 days', NULL),
    (repeat('a3', 32), repeat('0f', 32), 'Expired long ago', CURRENT_TIMESTAMP - INTERVAL '70 days', CURRENT_TIMESTAMP - INTERVAL '40 days', NULL),
    (repeat('a4', 32), repeat('0f', 32), 'Signed out long ago', CURRENT_TIMESTAMP - INTERVAL '50 days', CURRENT_TIMESTAMP + INTERVAL '5 days', CURRENT_TIMESTAMP - INTERVAL '31 days'),
    (repeat('a5', 32), repeat('0f', 32), 'Signed out lately', CURRENT_TIMESTAMP - INTERVAL '20 days', CURRENT_TIMESTAMP + INTERVAL '5 days', CURRENT_TIMESTAMP - INTERVAL '29 days'),
    (repeat('a6', 32), repeat('0f', 32), 'Expired lately', CURRENT_TIMESTAMP - INTERVAL '40 days', CURRENT_TIMESTAMP - INTERVAL '10 days', NULL);
  IF has_function_privilege('batmail_web', 'private.delete_ended_sessions()', 'EXECUTE')
     OR NOT has_function_privilege('batmail_worker', 'private.delete_ended_sessions()', 'EXECUTE') THEN
    RAISE EXCEPTION 'only the worker may call the session cleanup';
  END IF;
END
$$;

SET LOCAL ROLE batmail_worker;

DO $$
DECLARE
  removed INTEGER;
BEGIN
  removed := private.delete_ended_sessions();
  IF removed <> 2 THEN RAISE EXCEPTION 'the session cleanup removed % sessions, not 2', removed; END IF;
END
$$;

RESET ROLE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.sessions WHERE token_hash IN (repeat('a3', 32), repeat('a4', 32)))
     OR (SELECT count(*) FROM public.sessions WHERE token_hash IN (repeat('a2', 32), repeat('a5', 32), repeat('a6', 32))) <> 3 THEN
    RAISE EXCEPTION 'the session cleanup removed the wrong sessions';
  END IF;
END
$$;

SELECT 'sessions_validation=passed' AS validation_result;
