-- Scheduled backups, the update notice and the installed version: one row
-- each, the web app edits only the backup settings, the worker records only
-- a run's result and the release it found, and nobody else reaches them.
DO $$
BEGIN
  IF NOT has_table_privilege('batmail_web', 'public.backup_settings', 'SELECT,INSERT,UPDATE')
    OR has_table_privilege('batmail_web', 'public.backup_settings', 'DELETE')
    OR has_table_privilege('batmail_web', 'public.release_checks', 'INSERT')
    OR has_table_privilege('batmail_web', 'public.release_checks', 'UPDATE')
    OR has_table_privilege('batmail_web', 'public.install_state', 'INSERT')
    OR has_table_privilege('batmail_web', 'public.install_state', 'UPDATE')
  THEN
    RAISE EXCEPTION 'The web login reaches the operations tables beyond its part';
  END IF;

  IF has_column_privilege('batmail_worker', 'public.backup_settings', 'folder_path', 'UPDATE')
    OR has_column_privilege('batmail_worker', 'public.backup_settings', 'bucket_secret_vault_item_id', 'UPDATE')
    OR has_column_privilege('batmail_worker', 'public.backup_settings', 'enabled', 'INSERT')
    OR NOT has_column_privilege('batmail_worker', 'public.backup_settings', 'last_result', 'UPDATE')
    OR has_table_privilege('batmail_worker', 'public.install_state', 'SELECT')
  THEN
    RAISE EXCEPTION 'The worker reaches backup settings beyond recording a run';
  END IF;

  BEGIN
    INSERT INTO public.backup_settings (id) VALUES (2);
    RAISE EXCEPTION 'A second backup settings row was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.backup_settings (id, folder_path) VALUES (1, 'relative/path');
    RAISE EXCEPTION 'A relative backup folder was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.backup_settings (id, destination) VALUES (1, 'BUCKET');
    RAISE EXCEPTION 'A bucket destination without a bucket was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.backup_settings (id, keep_count) VALUES (1, 0);
    RAISE EXCEPTION 'Keeping no backups was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.release_checks (id, checked_at, latest_url) VALUES (1, now(), 'https://example.com/elsewhere');
    RAISE EXCEPTION 'A release link outside the project was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.install_state (id, app_version, migrated_at) VALUES (2, '1.0.0', now());
    RAISE EXCEPTION 'A second install state row was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'VaultSecretPurpose' AND e.enumlabel = 'BACKUP_DESTINATION_CREDENTIAL'
  ) THEN
    RAISE EXCEPTION 'The backup destination secret has no vault purpose';
  END IF;
END
$$;

SELECT 'operations_validation=passed' AS result;
