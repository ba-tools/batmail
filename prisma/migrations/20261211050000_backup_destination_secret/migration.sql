-- The secret key of a bucket that scheduled backups go to.
ALTER TYPE "VaultSecretPurpose" ADD VALUE IF NOT EXISTS 'BACKUP_DESTINATION_CREDENTIAL';
