-- The worker's own login can record a notice-queue read on a provider setup
-- and a backup's result (making the settings row if needed), and nothing more
-- on either table. Runs after all migrations, in the validation transaction,
-- which is rolled back.

DO $$
DECLARE
  domain UUID;
  connection UUID;
  setup UUID;
  refused BOOLEAN;
BEGIN
  INSERT INTO public.domains (name) VALUES ('grants.example.com') RETURNING id INTO domain;
  INSERT INTO public.provider_connections (provider, name) VALUES ('ses', 'Grants check') RETURNING id INTO connection;
  INSERT INTO public.domain_provider_setups (domain_id, connection_id, provider)
  VALUES (domain, connection, 'ses') RETURNING id INTO setup;
  DELETE FROM public.backup_settings;

  SET LOCAL ROLE batmail_worker;

  -- What the notice-queue read writes, exactly as the app sends it.
  UPDATE public.domain_provider_setups
     SET webhook_status = 'ENABLED', webhook_last_valid_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
   WHERE id = setup;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The worker could not record a notice-queue read';
  END IF;

  -- Anything else on the setup stays out of reach.
  refused := false;
  BEGIN
    UPDATE public.domain_provider_setups SET connection_id = connection WHERE id = setup;
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'The worker may change a setup beyond its webhook health';
  END IF;

  -- A backup's result, on an install whose settings row doesn't exist yet,
  -- as the app records it: only the last-run columns, the rest by default.
  INSERT INTO public.backup_settings (id, last_started_at, last_finished_at, last_result, last_error_code)
  VALUES (1, CURRENT_TIMESTAMP, NULL, NULL, NULL)
  ON CONFLICT (id) DO UPDATE
    SET last_started_at = EXCLUDED.last_started_at, last_finished_at = EXCLUDED.last_finished_at,
        last_result = EXCLUDED.last_result, last_error_code = EXCLUDED.last_error_code;
  INSERT INTO public.backup_settings (id, last_finished_at, last_result, last_file_name, last_bytes, last_error_code)
  VALUES (1, CURRENT_TIMESTAMP, 'SUCCEEDED'::"BackupRunResult", '/backups/a.backup', 10, NULL)
  ON CONFLICT (id) DO UPDATE
    SET last_finished_at = EXCLUDED.last_finished_at, last_result = EXCLUDED.last_result,
        last_file_name = EXCLUDED.last_file_name, last_bytes = EXCLUDED.last_bytes,
        last_error_code = EXCLUDED.last_error_code;

  -- The worker can't pick where backups go, or turn them off.
  refused := false;
  BEGIN
    UPDATE public.backup_settings SET folder_path = '/elsewhere' WHERE id = 1;
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'The worker may choose the backup folder';
  END IF;
  refused := false;
  BEGIN
    UPDATE public.backup_settings SET enabled = false WHERE id = 1;
  EXCEPTION WHEN insufficient_privilege THEN refused := true;
  END;
  IF NOT refused THEN
    RAISE EXCEPTION 'The worker may turn backups off';
  END IF;

  RESET ROLE;
END
$$;

SELECT 'worker_column_grants_validation=passed';
