-- Scheduled backups, the update notice and the version that last migrated.

CREATE TYPE "BackupDestinationKind" AS ENUM ('FOLDER', 'BUCKET');
CREATE TYPE "BackupRunResult" AS ENUM ('SUCCEEDED', 'FAILED');

CREATE TABLE "backup_settings" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "destination" "BackupDestinationKind" NOT NULL DEFAULT 'FOLDER',
    "folder_path" VARCHAR(1024),
    "bucket_name" VARCHAR(63),
    "bucket_prefix" VARCHAR(256),
    "bucket_endpoint" VARCHAR(2048),
    "bucket_region" VARCHAR(64),
    "bucket_access_key_id" VARCHAR(256),
    "bucket_secret_vault_item_id" UUID,
    "keep_count" SMALLINT NOT NULL DEFAULT 7,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_started_at" TIMESTAMPTZ,
    "last_finished_at" TIMESTAMPTZ,
    "last_result" "BackupRunResult",
    "last_file_name" VARCHAR(1024),
    "last_bytes" BIGINT,
    "last_error_code" VARCHAR(64),

    CONSTRAINT "backup_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "backup_settings_single_row" CHECK ("id" = 1),
    CONSTRAINT "backup_settings_keep_count" CHECK ("keep_count" BETWEEN 1 AND 365),
    CONSTRAINT "backup_settings_folder_absolute" CHECK ("folder_path" IS NULL OR "folder_path" LIKE '/%'),
    CONSTRAINT "backup_settings_bucket_named" CHECK ("destination" <> 'BUCKET' OR "bucket_name" IS NOT NULL),
    CONSTRAINT "backup_settings_bucket_keys_together" CHECK (("bucket_access_key_id" IS NULL) = ("bucket_secret_vault_item_id" IS NULL))
);

CREATE TABLE "release_checks" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "checked_at" TIMESTAMPTZ NOT NULL,
    "latest_version" VARCHAR(64),
    "latest_url" VARCHAR(2048),
    "published_at" TIMESTAMPTZ,
    "error_code" VARCHAR(64),

    CONSTRAINT "release_checks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "release_checks_single_row" CHECK ("id" = 1),
    CONSTRAINT "release_checks_url_https" CHECK ("latest_url" IS NULL OR "latest_url" LIKE 'https://github.com/%')
);

CREATE TABLE "install_state" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "app_version" VARCHAR(64) NOT NULL,
    "migrated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "install_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "install_state_single_row" CHECK ("id" = 1)
);

-- The web app edits the backup settings and reads the update notice.
GRANT SELECT, INSERT, UPDATE ON TABLE public.backup_settings TO batmail_web;
GRANT SELECT ON TABLE public.release_checks, public.install_state TO batmail_web;

-- The worker records each run's result and the release it found.
GRANT SELECT ON TABLE public.backup_settings TO batmail_worker;
GRANT INSERT (id, last_started_at, last_finished_at, last_result, last_file_name, last_bytes, last_error_code),
  UPDATE (last_started_at, last_finished_at, last_result, last_file_name, last_bytes, last_error_code)
  ON TABLE public.backup_settings TO batmail_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.release_checks TO batmail_worker;
