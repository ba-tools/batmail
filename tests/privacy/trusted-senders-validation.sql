-- Trusted senders: who may reach the table, and the address rules.
-- Runs after all migrations, in the validation transaction.

DO $$
DECLARE
  role_name TEXT;
BEGIN
  IF to_regclass('public.trusted_senders') IS NULL THEN
    RAISE EXCEPTION 'trusted_senders is missing';
  END IF;

  -- The worker gets nothing; the web app reads, adds and removes.
  FOREACH role_name IN ARRAY ARRAY['batmail_worker'] LOOP
    IF has_table_privilege(role_name, 'public.trusted_senders', 'SELECT')
      OR has_table_privilege(role_name, 'public.trusted_senders', 'INSERT')
      OR has_table_privilege(role_name, 'public.trusted_senders', 'UPDATE')
      OR has_table_privilege(role_name, 'public.trusted_senders', 'DELETE')
    THEN
      RAISE EXCEPTION '% must have no privileges on trusted_senders', role_name;
    END IF;
  END LOOP;
  IF NOT has_table_privilege('batmail_web', 'public.trusted_senders', 'SELECT')
    OR NOT has_table_privilege('batmail_web', 'public.trusted_senders', 'INSERT')
    OR NOT has_table_privilege('batmail_web', 'public.trusted_senders', 'DELETE')
    OR has_table_privilege('batmail_web', 'public.trusted_senders', 'UPDATE')
  THEN
    RAISE EXCEPTION 'batmail_web must have exactly SELECT, INSERT, DELETE on trusted_senders';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = 'trusted_senders'
      AND grantee NOT IN ('batmail_web')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.trusted_senders'::regclass)
  ) THEN
    RAISE EXCEPTION 'A role other than the web login can reach trusted_senders';
  END IF;

  INSERT INTO public.trusted_senders (address)
  VALUES ('ada@example.com');

  BEGIN
    INSERT INTO public.trusted_senders (address)
    VALUES ('ada@example.com');
    RAISE EXCEPTION 'A duplicate trusted sender was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.trusted_senders (address)
    VALUES ('Ada@Example.com');
    RAISE EXCEPTION 'A trusted sender that is not lower case was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.trusted_senders (address)
    VALUES ('Ada <ada@example.com>');
    RAISE EXCEPTION 'A trusted sender with a display name was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.trusted_senders (address)
    VALUES ('not-an-address');
    RAISE EXCEPTION 'A trusted sender without an @ was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;

SELECT 'trusted_senders_validation=passed' AS validation_result;
