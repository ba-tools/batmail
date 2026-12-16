-- Privacy settings: who may reach the table, one row only, known values.
-- Runs after all migrations, in the validation transaction.

DO $$
BEGIN
  IF to_regclass('public.privacy_settings') IS NULL THEN
    RAISE EXCEPTION 'privacy_settings is missing';
  END IF;

  -- The web app reads and changes it; the worker gets nothing.
  IF has_table_privilege('batmail_worker', 'public.privacy_settings', 'SELECT')
    OR has_table_privilege('batmail_worker', 'public.privacy_settings', 'INSERT')
    OR has_table_privilege('batmail_worker', 'public.privacy_settings', 'UPDATE')
    OR has_table_privilege('batmail_worker', 'public.privacy_settings', 'DELETE')
  THEN
    RAISE EXCEPTION 'batmail_worker must have no privileges on privacy_settings';
  END IF;
  IF NOT has_table_privilege('batmail_web', 'public.privacy_settings', 'SELECT')
    OR NOT has_table_privilege('batmail_web', 'public.privacy_settings', 'INSERT')
    OR NOT has_table_privilege('batmail_web', 'public.privacy_settings', 'UPDATE')
    OR has_table_privilege('batmail_web', 'public.privacy_settings', 'DELETE')
  THEN
    RAISE EXCEPTION 'batmail_web must have exactly SELECT, INSERT, UPDATE on privacy_settings';
  END IF;

  INSERT INTO public.privacy_settings (id) VALUES (true);
  IF (SELECT remote_content FROM public.privacy_settings) <> 'BLOCK' THEN
    RAISE EXCEPTION 'Remote content must be blocked by default';
  END IF;

  BEGIN
    INSERT INTO public.privacy_settings (id) VALUES (false);
    RAISE EXCEPTION 'A second privacy settings row was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.privacy_settings SET remote_content = 'ALWAYS';
    RAISE EXCEPTION 'An unknown remote-content default was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;

SELECT 'privacy_settings_validation=passed' AS validation_result;
