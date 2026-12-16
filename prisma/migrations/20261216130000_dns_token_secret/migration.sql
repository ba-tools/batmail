-- A Cloudflare token that may only change DNS.
ALTER TYPE "VaultSecretPurpose" ADD VALUE IF NOT EXISTS 'DNS_HOST_CREDENTIAL';
