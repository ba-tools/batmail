-- The whole schema, in one migration.
--
-- Three database logins take part:
--   * the migration login owns every object (it runs this file);
--   * batmail_web serves the app and holds only the verbs the app uses;
--   * batmail_worker runs background work with fewer verbs still, and
--     row-level security narrows three tables further for it.
-- The logins and their passwords are made outside migrations (the database
-- container's init script, or the test harness); this file makes them only
-- if they are missing, without a password, so the grants below always apply.
--
-- A later migration that adds a table grants its verbs explicitly: no
-- default privileges are set, so a new table is closed until it says so.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'batmail_web') THEN
    CREATE ROLE batmail_web LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'batmail_worker') THEN
    CREATE ROLE batmail_worker LOGIN;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname IN ('batmail_web', 'batmail_worker')
      AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreatedb OR rolcreaterole)
  ) THEN
    RAISE EXCEPTION
      'Batmail runtime logins must not be superuser, BYPASSRLS, replication, CREATEDB or CREATEROLE roles';
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO batmail_web, batmail_worker', current_database());
END
$$;

ALTER ROLE batmail_web WITH NOINHERIT;
ALTER ROLE batmail_worker WITH NOINHERIT;

-- Nothing in public is reachable without a grant below.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON TABLE public._prisma_migrations FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Tables, types, indexes and keys
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "VaultSecretPurpose" AS ENUM ('DOMAIN_RESEND_API_KEY', 'DOMAIN_RESEND_WEBHOOK_SECRET', 'PUSH_SUBSCRIPTION', 'PROVIDER_CLOUDFLARE_CREDENTIAL', 'DOMAIN_RELAY_SIGNING_SECRET', 'PROVIDER_SES_CREDENTIAL');

-- CreateEnum
CREATE TYPE "DomainLifecycle" AS ENUM ('ACTIVE', 'ARCHIVING', 'ARCHIVED', 'RESTORING', 'DELETED');

-- CreateEnum
CREATE TYPE "DomainVerificationStatus" AS ENUM ('UNKNOWN', 'NOT_STARTED', 'PENDING', 'VERIFIED', 'PARTIALLY_VERIFIED', 'FAILED', 'PARTIALLY_FAILED');

-- CreateEnum
CREATE TYPE "DomainDnsRecordStatus" AS ENUM ('UNKNOWN', 'NOT_STARTED', 'PENDING', 'VERIFIED', 'FAILED', 'TEMPORARY_FAILURE');

-- CreateEnum
CREATE TYPE "DomainWebhookStatus" AS ENUM ('UNKNOWN', 'ENABLED', 'DISABLED', 'MISSING', 'ERROR');

-- CreateEnum
CREATE TYPE "ProviderCredentialStatus" AS ENUM ('ACTIVE', 'RETIRING', 'RETIRED');

-- CreateEnum
CREATE TYPE "ProviderConnectionStatus" AS ENUM ('ACTIVE', 'REMOVED');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('STAGING', 'READY', 'PURGE_PENDING', 'PURGED', 'FAILED');

-- CreateEnum
CREATE TYPE "MessageRecipientType" AS ENUM ('TO', 'CC', 'BCC', 'REPLY_TO');

-- CreateEnum
CREATE TYPE "MailboxFolder" AS ENUM ('INBOX', 'SENT', 'ARCHIVE', 'TRASH', 'SPAM');

-- CreateEnum
CREATE TYPE "DraftStatus" AS ENUM ('ACTIVE', 'QUEUED', 'SENT', 'DISCARDED');

-- CreateEnum
CREATE TYPE "AttachmentDisposition" AS ENUM ('ATTACHMENT', 'INLINE', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AttachmentScanStatus" AS ENUM ('PENDING', 'CLEAN', 'INFECTED', 'ERROR', 'UNSCANNED');

-- CreateEnum
CREATE TYPE "StorageObjectKind" AS ENUM ('RAW_SOURCE', 'HTML_BODY', 'TEXT_BODY', 'ATTACHMENT');

-- CreateEnum
CREATE TYPE "StorageObjectState" AS ENUM ('STAGED', 'AVAILABLE', 'AVAILABLE_UNVERIFIED', 'DELETE_PENDING', 'DELETED', 'MISSING', 'ERROR');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('QUEUED', 'SENDING', 'ACCEPTED', 'DELIVERED', 'DELAYED', 'BOUNCED', 'COMPLAINED', 'FAILED', 'CANCELLED', 'UNKNOWN_REQUIRES_REVIEW');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'RETRY_SCHEDULED', 'SUCCEEDED', 'DEAD_LETTER', 'CANCELLED');

-- CreateEnum
CREATE TYPE "JobErrorCategory" AS ENUM ('TRANSIENT', 'PERMANENT', 'AMBIGUOUS', 'RATE_LIMITED');

-- CreateEnum
CREATE TYPE "OutboxEventStatus" AS ENUM ('PENDING', 'RUNNING', 'RETRY_SCHEDULED', 'PUBLISHED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('OWNER', 'WORKER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "AuditResult" AS ENUM ('SUCCEEDED', 'DENIED', 'FAILED');

-- CreateEnum
CREATE TYPE "RoutingAction" AS ENUM ('DELIVER', 'FORWARD', 'REJECT');

-- CreateEnum
CREATE TYPE "DnsRecordChangeAction" AS ENUM ('CREATED', 'MODIFIED', 'ADOPTED');

-- CreateEnum
CREATE TYPE "DraftAttachmentState" AS ENUM ('CHECKING', 'READY', 'REJECTED', 'DETACHED', 'SENT');

-- CreateEnum
CREATE TYPE "PushContentMode" AS ENUM ('SENDER_AND_SUBJECT', 'NO_CONTENT');

-- CreateTable
CREATE TABLE "accounts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email_address" TEXT NOT NULL,
    "display_name" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "domain_id" UUID NOT NULL,
    "retired_at" TIMESTAMPTZ,
    "deleted_at" TIMESTAMPTZ,
    "archived_at" TIMESTAMPTZ,
    "signature_html" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "domains" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "verification_status" "DomainVerificationStatus" NOT NULL DEFAULT 'UNKNOWN',
    "verification_checked_at" TIMESTAMPTZ,
    "sending_enabled" BOOLEAN NOT NULL DEFAULT false,
    "receiving_enabled" BOOLEAN NOT NULL DEFAULT false,
    "receiving_connection_id" UUID,
    "sending_connection_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lifecycle" "DomainLifecycle" NOT NULL DEFAULT 'ACTIVE',
    "archived_at" TIMESTAMPTZ,
    "deleted_at" TIMESTAMPTZ,
    "restore_started_at" TIMESTAMPTZ,
    "receiving_since" TIMESTAMPTZ,
    "catch_all_account_id" UUID,

    CONSTRAINT "domains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "address_aliases" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "email_address" VARCHAR(320) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "address_aliases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "routing_rules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "match_recipient" VARCHAR(130),
    "match_from" VARCHAR(320),
    "match_subject" VARCHAR(200),
    "action" "RoutingAction" NOT NULL,
    "account_id" UUID,
    "forward_to" VARCHAR(320),
    "label" VARCHAR(64),
    "skip_inbox" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "routing_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dns_record_changes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "dns_provider" VARCHAR(32) NOT NULL DEFAULT 'cloudflare',
    "zone_id" VARCHAR(64) NOT NULL,
    "record_id" VARCHAR(64) NOT NULL,
    "action" "DnsRecordChangeAction" NOT NULL,
    "type" VARCHAR(16) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "content_before" TEXT,
    "priority_before" INTEGER,
    "content_set" TEXT NOT NULL,
    "priority_set" INTEGER,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "undo_requested_at" TIMESTAMPTZ,
    "undone_at" TIMESTAMPTZ,

    CONSTRAINT "dns_record_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "domain_dns_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "provider_record" VARCHAR(64) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "type" VARCHAR(16) NOT NULL,
    "value" TEXT NOT NULL,
    "ttl" VARCHAR(64),
    "priority" INTEGER,
    "status" "DomainDnsRecordStatus" NOT NULL DEFAULT 'UNKNOWN',
    "checked_at" TIMESTAMPTZ NOT NULL,
    "setup_id" UUID NOT NULL,

    CONSTRAINT "domain_dns_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_connections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "provider" VARCHAR(32) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "status" "ProviderConnectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "capabilities" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "checked_at" TIMESTAMPTZ,
    "removed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_connection_credentials" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "connection_id" UUID NOT NULL,
    "vault_item_id" UUID,
    "status" "ProviderCredentialStatus" NOT NULL DEFAULT 'ACTIVE',
    "verified_at" TIMESTAMPTZ,
    "activated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiring_at" TIMESTAMPTZ,
    "retired_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_connection_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "domain_provider_setups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "provider" VARCHAR(32) NOT NULL,
    "provider_domain_id" TEXT,
    "region" VARCHAR(64),
    "verification_status" "DomainVerificationStatus" NOT NULL DEFAULT 'UNKNOWN',
    "verification_checked_at" TIMESTAMPTZ,
    "sending_enabled" BOOLEAN NOT NULL DEFAULT false,
    "receiving_enabled" BOOLEAN NOT NULL DEFAULT false,
    "webhook_id" TEXT,
    "webhook_secret_vault_item_id" UUID,
    "webhook_status" "DomainWebhookStatus" NOT NULL DEFAULT 'UNKNOWN',
    "webhook_endpoint" VARCHAR(2048),
    "webhook_events" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "webhook_checked_at" TIMESTAMPTZ,
    "webhook_last_valid_at" TIMESTAMPTZ,
    "provider_state" JSONB NOT NULL DEFAULT '{}',
    "archived_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "domain_provider_setups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_receipts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'resend',
    "provider_email_id" TEXT NOT NULL,
    "provider_event_id" TEXT,
    "payload_hash" TEXT,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "lease_expires_at" TIMESTAMPTZ,
    "message_id" UUID,
    "last_error_code" TEXT,
    "first_seen_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_attempt_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ,
    "connection_id" UUID NOT NULL,

    CONSTRAINT "inbound_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vault_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "purpose" "VaultSecretPurpose" NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "nonce" BYTEA NOT NULL,
    "auth_tag" BYTEA NOT NULL,
    "wrapped_data_key" BYTEA NOT NULL,
    "wrapped_data_key_nonce" BYTEA NOT NULL,
    "wrapped_data_key_auth_tag" BYTEA NOT NULL,
    "key_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vault_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "threads" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "thread_id" UUID NOT NULL,
    "sending_account_id" UUID,
    "client_idempotency_key" VARCHAR(255),
    "direction" "MessageDirection" NOT NULL,
    "status" "MessageStatus" NOT NULL DEFAULT 'STAGING',
    "provider" VARCHAR(32),
    "provider_message_id" TEXT,
    "provider_timestamp" TIMESTAMPTZ,
    "rfc_message_id" TEXT,
    "delivered_rfc_message_id" TEXT,
    "in_reply_to" TEXT,
    "references" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "from_address" TEXT NOT NULL,
    "from_name" TEXT,
    "subject" TEXT,
    "text_body" TEXT,
    "headers" JSONB,
    "spf_result" VARCHAR(16),
    "dkim_result" VARCHAR(16),
    "dmarc_result" VARCHAR(16),
    "auth_results_source" VARCHAR(16),
    "search_document" tsvector,
    "content_frozen_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ready_at" TIMESTAMPTZ,
    "purge_requested_at" TIMESTAMPTZ,
    "purged_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contacts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "account_id" UUID NOT NULL,
    "normalized_address" VARCHAR(320) NOT NULL,
    "address" VARCHAR(320) NOT NULL,
    "display_name" VARCHAR(200),
    "sent_count" INTEGER NOT NULL DEFAULT 0,
    "received_count" INTEGER NOT NULL DEFAULT 0,
    "last_sent_at" TIMESTAMPTZ,
    "last_received_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_recipients" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "type" "MessageRecipientType" NOT NULL,
    "address" TEXT NOT NULL,
    "normalized_address" TEXT NOT NULL,
    "display_name" TEXT,
    "ordinal" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sender_reputations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "account_id" UUID NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "value" VARCHAR(320) NOT NULL,
    "spam_count" INTEGER NOT NULL DEFAULT 0,
    "ham_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sender_reputations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mailbox_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "folder" "MailboxFolder" NOT NULL,
    "previous_folder" "MailboxFolder",
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "is_starred" BOOLEAN NOT NULL DEFAULT false,
    "labels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "trashed_at" TIMESTAMPTZ,
    "purge_eligible_at" TIMESTAMPTZ,
    "purged_at" TIMESTAMPTZ,
    "spam_score" REAL,
    "spam_reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "spam_verdict" VARCHAR(8),
    "contact_counted" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mailbox_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drafts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "account_id" UUID NOT NULL,
    "thread_id" UUID,
    "parent_message_id" UUID,
    "queued_message_id" UUID,
    "client_idempotency_key" VARCHAR(128),
    "status" "DraftStatus" NOT NULL DEFAULT 'ACTIVE',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "subject" TEXT,
    "text_body" TEXT,
    "html_body" TEXT,
    "include_signature" BOOLEAN NOT NULL DEFAULT true,
    "last_acknowledged_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "draft_recipients" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "draft_id" UUID NOT NULL,
    "type" "MessageRecipientType" NOT NULL,
    "address" TEXT NOT NULL,
    "normalized_address" TEXT NOT NULL,
    "display_name" TEXT,
    "ordinal" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "draft_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_attachments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "provider_attachment_id" TEXT,
    "part_ordinal" INTEGER,
    "filename" TEXT NOT NULL,
    "declared_content_type" TEXT,
    "detected_content_type" TEXT,
    "disposition" "AttachmentDisposition" NOT NULL DEFAULT 'UNKNOWN',
    "content_id" TEXT,
    "size_bytes" BIGINT,
    "sha256" CHAR(64),
    "scan_status" "AttachmentScanStatus" NOT NULL DEFAULT 'PENDING',
    "scan_detail_code" TEXT,
    "scanned_at" TIMESTAMPTZ,
    "risk_reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "risk_checked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "storage_objects" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "attachment_id" UUID,
    "kind" "StorageObjectKind" NOT NULL,
    "bucket" VARCHAR(64) NOT NULL,
    "object_key" TEXT NOT NULL,
    "state" "StorageObjectState" NOT NULL DEFAULT 'STAGED',
    "sha256" CHAR(64),
    "size_bytes" BIGINT,
    "staged_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "available_at" TIMESTAMPTZ,
    "last_verified_at" TIMESTAMPTZ,
    "delete_requested_at" TIMESTAMPTZ,
    "deleted_at" TIMESTAMPTZ,
    "last_error_code" TEXT,

    CONSTRAINT "storage_objects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "message_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'QUEUED',
    "provider" VARCHAR(32) NOT NULL,
    "provider_idempotency_key" TEXT NOT NULL,
    "provider_message_id" TEXT,
    "connection_id" UUID,
    "request_hash" CHAR(64) NOT NULL,
    "provider_event_type" TEXT,
    "last_error_code" TEXT,
    "started_at" TIMESTAMPTZ,
    "accepted_at" TIMESTAMPTZ,
    "reconciled_at" TIMESTAMPTZ,
    "completed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_mail_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "delivery_attempt_id" UUID,
    "provider" VARCHAR(32) NOT NULL,
    "provider_event_id" VARCHAR(255) NOT NULL,
    "provider_message_id" VARCHAR(255) NOT NULL,
    "event_type" VARCHAR(128) NOT NULL,
    "delivery_status" "DeliveryStatus",
    "payload_hash" CHAR(64) NOT NULL,
    "occurred_at" TIMESTAMPTZ NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recipient_outcomes" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "provider_mail_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "queue" VARCHAR(64) NOT NULL,
    "type" VARCHAR(128) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 10,
    "run_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_owner" VARCHAR(128),
    "lease_expires_at" TIMESTAMPTZ,
    "last_error_category" "JobErrorCategory",
    "last_error_code" VARCHAR(128),
    "dead_letter_reason" VARCHAR(512),
    "correlation_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ,
    "dead_lettered_at" TIMESTAMPTZ,

    CONSTRAINT "jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "topic" VARCHAR(128) NOT NULL,
    "event_type" VARCHAR(128) NOT NULL,
    "aggregate_type" VARCHAR(128) NOT NULL,
    "aggregate_id" VARCHAR(255) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "OutboxEventStatus" NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 10,
    "available_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_owner" VARCHAR(128),
    "lease_expires_at" TIMESTAMPTZ,
    "last_error_category" "JobErrorCategory",
    "last_error_code" VARCHAR(128),
    "dead_letter_reason" VARCHAR(512),
    "correlation_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ,
    "dead_lettered_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "correlation_id" UUID NOT NULL,
    "actor_type" "AuditActorType" NOT NULL,
    "actor_id" VARCHAR(255),
    "source" VARCHAR(64) NOT NULL,
    "action" VARCHAR(128) NOT NULL,
    "target_type" VARCHAR(128) NOT NULL,
    "target_id" VARCHAR(255),
    "result" "AuditResult" NOT NULL,
    "reason_code" VARCHAR(128),
    "policy_reference" VARCHAR(255),
    "safe_metadata" JSONB,
    "recovery" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trusted_senders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "address" VARCHAR(320) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trusted_senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "draft_attachments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "draft_id" UUID NOT NULL,
    "filename" VARCHAR(255) NOT NULL,
    "declared_content_type" VARCHAR(255) NOT NULL,
    "detected_content_type" VARCHAR(255),
    "size_bytes" BIGINT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "bucket" VARCHAR(64) NOT NULL,
    "object_key" TEXT NOT NULL,
    "state" "DraftAttachmentState" NOT NULL DEFAULT 'CHECKING',
    "scan_status" "AttachmentScanStatus" NOT NULL DEFAULT 'PENDING',
    "reject_reason" VARCHAR(64),
    "client_upload_key" VARCHAR(128),
    "checked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "draft_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_devices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(80) NOT NULL,
    "content_mode" "PushContentMode" NOT NULL DEFAULT 'SENDER_AND_SUBJECT',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "endpoint_hash" CHAR(64) NOT NULL,
    "subscription_vault_item_id" UUID,
    "last_seen_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suppressed_addresses" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "address" VARCHAR(320) NOT NULL,
    "reason" VARCHAR(16) NOT NULL,
    "detail_code" VARCHAR(64),
    "provider" VARCHAR(32),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "suppressed_addresses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "domain_auth_checks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "domain_id" UUID NOT NULL,
    "spf" VARCHAR(12) NOT NULL,
    "dkim" VARCHAR(12) NOT NULL,
    "dmarc" VARCHAR(12) NOT NULL,
    "findings" JSONB NOT NULL DEFAULT '[]',
    "checked_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "domain_auth_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "token_hash" CHAR(64) NOT NULL,
    "access_key_fingerprint" CHAR(64) NOT NULL,
    "device_label" VARCHAR(80) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "revoked_at" TIMESTAMPTZ,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_accounts_domain_id" ON "accounts"("domain_id");

-- CreateIndex
CREATE INDEX "idx_accounts_retired_at" ON "accounts"("retired_at");

-- CreateIndex
CREATE INDEX "idx_accounts_email_address" ON "accounts"("email_address");

-- CreateIndex
CREATE INDEX "idx_domains_lifecycle" ON "domains"("lifecycle");

-- CreateIndex
CREATE INDEX "idx_domains_receiving_connection" ON "domains"("receiving_connection_id");

-- CreateIndex
CREATE INDEX "idx_domains_sending_connection" ON "domains"("sending_connection_id");

-- CreateIndex
CREATE INDEX "idx_address_aliases_account" ON "address_aliases"("account_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_address_aliases_domain_address" ON "address_aliases"("domain_id", "email_address");

-- CreateIndex
CREATE INDEX "idx_routing_rules_domain_position" ON "routing_rules"("domain_id", "position");

-- CreateIndex
CREATE INDEX "idx_dns_record_changes_domain" ON "dns_record_changes"("domain_id");

-- CreateIndex
CREATE INDEX "idx_dns_record_changes_record" ON "dns_record_changes"("zone_id", "record_id");

-- CreateIndex
CREATE INDEX "idx_domain_dns_records_domain" ON "domain_dns_records"("domain_id");

-- CreateIndex
CREATE INDEX "idx_domain_dns_records_setup" ON "domain_dns_records"("setup_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_provider_connections_id_provider" ON "provider_connections"("id", "provider");

-- CreateIndex
CREATE INDEX "idx_provider_connection_credentials_connection_status" ON "provider_connection_credentials"("connection_id", "status");

-- CreateIndex
CREATE INDEX "idx_provider_connection_credentials_vault_item_id" ON "provider_connection_credentials"("vault_item_id");

-- CreateIndex
CREATE INDEX "idx_domain_provider_setups_domain" ON "domain_provider_setups"("domain_id");

-- CreateIndex
CREATE INDEX "idx_domain_provider_setups_webhook_secret" ON "domain_provider_setups"("webhook_secret_vault_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_domain_provider_setups_domain_provider" ON "domain_provider_setups"("domain_id", "provider");

-- CreateIndex
CREATE INDEX "idx_inbound_receipts_status_attempt" ON "inbound_receipts"("status", "last_attempt_at");

-- CreateIndex
CREATE INDEX "idx_inbound_receipts_domain_id" ON "inbound_receipts"("domain_id");

-- CreateIndex
CREATE INDEX "idx_inbound_receipts_message_id" ON "inbound_receipts"("message_id");

-- CreateIndex
CREATE INDEX "idx_inbound_receipts_connection_id" ON "inbound_receipts"("connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_inbound_receipts_provider_email" ON "inbound_receipts"("provider", "provider_email_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_inbound_receipts_domain_provider_event" ON "inbound_receipts"("domain_id", "provider", "provider_event_id");

-- CreateIndex
CREATE INDEX "idx_vault_items_purpose" ON "vault_items"("purpose");

-- CreateIndex
CREATE INDEX "idx_threads_updated" ON "threads"("updated_at" DESC);

-- CreateIndex
CREATE INDEX "idx_messages_provider_message" ON "messages"("provider", "provider_message_id");

-- CreateIndex
CREATE INDEX "idx_messages_rfc_message" ON "messages"("rfc_message_id");

-- CreateIndex
CREATE INDEX "idx_messages_delivered_rfc_message" ON "messages"("delivered_rfc_message_id");

-- CreateIndex
CREATE INDEX "idx_messages_thread_timestamp" ON "messages"("thread_id", "provider_timestamp");

-- CreateIndex
CREATE INDEX "idx_messages_status" ON "messages"("status");

-- CreateIndex
CREATE UNIQUE INDEX "uq_messages_client_idempotency" ON "messages"("client_idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_contacts_account_address" ON "contacts"("account_id", "normalized_address");

-- CreateIndex
CREATE INDEX "idx_message_recipients_address" ON "message_recipients"("normalized_address");

-- CreateIndex
CREATE UNIQUE INDEX "uq_message_recipients_message_type_ordinal" ON "message_recipients"("message_id", "type", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "uq_sender_reputations_account_kind_value" ON "sender_reputations"("account_id", "kind", "value");

-- CreateIndex
CREATE INDEX "idx_mailbox_items_account_folder" ON "mailbox_items"("account_id", "folder", "purged_at");

-- CreateIndex
CREATE INDEX "idx_mailbox_items_folder_updated" ON "mailbox_items"("folder", "updated_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_mailbox_items_message_account" ON "mailbox_items"("message_id", "account_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_drafts_queued_message" ON "drafts"("queued_message_id");

-- CreateIndex
CREATE INDEX "idx_drafts_account_status" ON "drafts"("account_id", "status", "updated_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_drafts_client_idempotency" ON "drafts"("client_idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_draft_recipients_draft_type_ordinal" ON "draft_recipients"("draft_id", "type", "ordinal");

-- CreateIndex
CREATE INDEX "idx_message_attachments_scan" ON "message_attachments"("scan_status");

-- CreateIndex
CREATE UNIQUE INDEX "uq_message_attachments_message_provider_attachment" ON "message_attachments"("message_id", "provider_attachment_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_message_attachments_message_part" ON "message_attachments"("message_id", "part_ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "uq_storage_objects_attachment" ON "storage_objects"("attachment_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_objects_object_key_key" ON "storage_objects"("object_key");

-- CreateIndex
CREATE INDEX "idx_storage_objects_state_kind" ON "storage_objects"("state", "kind");

-- CreateIndex
CREATE INDEX "idx_storage_objects_message" ON "storage_objects"("message_id");

-- CreateIndex
CREATE INDEX "idx_delivery_attempts_status" ON "delivery_attempts"("status", "updated_at");

-- CreateIndex
CREATE INDEX "idx_delivery_attempts_connection_id" ON "delivery_attempts"("connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_delivery_attempts_message_number" ON "delivery_attempts"("message_id", "attempt_number");

-- CreateIndex
CREATE UNIQUE INDEX "uq_delivery_attempts_provider_idempotency" ON "delivery_attempts"("provider", "provider_idempotency_key");

-- CreateIndex
CREATE INDEX "idx_provider_mail_events_message" ON "provider_mail_events"("provider_message_id", "occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_provider_mail_events_domain_provider_event" ON "provider_mail_events"("domain_id", "provider", "provider_event_id");

-- CreateIndex
CREATE INDEX "idx_jobs_claim" ON "jobs"("queue", "status", "run_at", "priority" DESC, "created_at");

-- CreateIndex
CREATE INDEX "idx_jobs_status" ON "jobs"("status", "created_at");

-- CreateIndex
CREATE INDEX "idx_jobs_abandoned_leases" ON "jobs"("status", "lease_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_jobs_queue_idempotency" ON "jobs"("queue", "idempotency_key");

-- CreateIndex
CREATE INDEX "idx_outbox_events_claim" ON "outbox_events"("status", "available_at", "created_at");

-- CreateIndex
CREATE INDEX "idx_outbox_events_status" ON "outbox_events"("status", "created_at");

-- CreateIndex
CREATE INDEX "idx_outbox_events_abandoned_leases" ON "outbox_events"("status", "lease_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_outbox_events_topic_idempotency" ON "outbox_events"("topic", "idempotency_key");

-- CreateIndex
CREATE INDEX "idx_audit_events_created" ON "audit_events"("created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_audit_events_correlation_id" ON "audit_events"("correlation_id");

-- CreateIndex
CREATE INDEX "idx_audit_events_target" ON "audit_events"("target_type", "target_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_trusted_senders_address" ON "trusted_senders"("address");

-- CreateIndex
CREATE UNIQUE INDEX "uq_draft_attachments_object_key" ON "draft_attachments"("object_key");

-- CreateIndex
CREATE INDEX "idx_draft_attachments_draft" ON "draft_attachments"("draft_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_draft_attachments_upload_key" ON "draft_attachments"("draft_id", "client_upload_key");

-- CreateIndex
CREATE INDEX "idx_suppressed_addresses_created" ON "suppressed_addresses"("created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_suppressed_addresses_address" ON "suppressed_addresses"("address");

-- CreateIndex
CREATE UNIQUE INDEX "uq_domain_auth_checks_domain" ON "domain_auth_checks"("domain_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_sessions_token_hash" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "idx_sessions_expires_at" ON "sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_domain_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "domains" ADD CONSTRAINT "domains_catch_all_account_fkey" FOREIGN KEY ("catch_all_account_id") REFERENCES "accounts"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "domains" ADD CONSTRAINT "domains_receiving_connection_fkey" FOREIGN KEY ("receiving_connection_id") REFERENCES "provider_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "domains" ADD CONSTRAINT "domains_sending_connection_fkey" FOREIGN KEY ("sending_connection_id") REFERENCES "provider_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "address_aliases" ADD CONSTRAINT "address_aliases_domain_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "address_aliases" ADD CONSTRAINT "address_aliases_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_domain_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "dns_record_changes" ADD CONSTRAINT "dns_record_changes_domain_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "domain_dns_records" ADD CONSTRAINT "domain_dns_records_domain_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "domain_dns_records" ADD CONSTRAINT "domain_dns_records_setup_fkey" FOREIGN KEY ("setup_id") REFERENCES "domain_provider_setups"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "provider_connection_credentials" ADD CONSTRAINT "provider_connection_credentials_connection_fkey" FOREIGN KEY ("connection_id") REFERENCES "provider_connections"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "provider_connection_credentials" ADD CONSTRAINT "provider_connection_credentials_vault_item_fkey" FOREIGN KEY ("vault_item_id") REFERENCES "vault_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "domain_provider_setups" ADD CONSTRAINT "domain_provider_setups_domain_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "domain_provider_setups" ADD CONSTRAINT "domain_provider_setups_connection_fkey" FOREIGN KEY ("connection_id", "provider") REFERENCES "provider_connections"("id", "provider") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "domain_provider_setups" ADD CONSTRAINT "domain_provider_setups_webhook_secret_fkey" FOREIGN KEY ("webhook_secret_vault_item_id") REFERENCES "vault_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_receipts" ADD CONSTRAINT "inbound_receipts_domain_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_receipts" ADD CONSTRAINT "inbound_receipts_connection_fkey" FOREIGN KEY ("connection_id") REFERENCES "provider_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_receipts" ADD CONSTRAINT "inbound_receipts_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "threads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_sending_account_id_fkey" FOREIGN KEY ("sending_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "message_recipients" ADD CONSTRAINT "message_recipients_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sender_reputations" ADD CONSTRAINT "sender_reputations_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "mailbox_items" ADD CONSTRAINT "mailbox_items_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mailbox_items" ADD CONSTRAINT "mailbox_items_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "threads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_parent_message_id_fkey" FOREIGN KEY ("parent_message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_queued_message_id_fkey" FOREIGN KEY ("queued_message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "draft_recipients" ADD CONSTRAINT "draft_recipients_draft_id_fkey" FOREIGN KEY ("draft_id") REFERENCES "drafts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_objects" ADD CONSTRAINT "storage_objects_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_objects" ADD CONSTRAINT "storage_objects_attachment_id_fkey" FOREIGN KEY ("attachment_id") REFERENCES "message_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_connection_fkey" FOREIGN KEY ("connection_id") REFERENCES "provider_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_mail_events" ADD CONSTRAINT "provider_mail_events_domain_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_mail_events" ADD CONSTRAINT "provider_mail_events_delivery_attempt_id_fkey" FOREIGN KEY ("delivery_attempt_id") REFERENCES "delivery_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "draft_attachments" ADD CONSTRAINT "draft_attachments_draft_fkey" FOREIGN KEY ("draft_id") REFERENCES "drafts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_subscription_vault_item_fkey" FOREIGN KEY ("subscription_vault_item_id") REFERENCES "vault_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "domain_auth_checks" ADD CONSTRAINT "domain_auth_checks_domain_fkey" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- ---------------------------------------------------------------------------
-- What Prisma can't describe
-- ---------------------------------------------------------------------------

-- Lists are never null.
ALTER TABLE public.provider_connections ALTER COLUMN capabilities SET NOT NULL;
ALTER TABLE public.domain_provider_setups ALTER COLUMN webhook_events SET NOT NULL;
ALTER TABLE public.mailbox_items ALTER COLUMN labels SET NOT NULL;
ALTER TABLE public.mailbox_items ALTER COLUMN spam_reasons SET DEFAULT '{}'::text[];
ALTER TABLE public.mailbox_items ALTER COLUMN spam_reasons SET NOT NULL;
ALTER TABLE public.message_attachments ALTER COLUMN risk_reasons SET DEFAULT '{}'::text[];
ALTER TABLE public.message_attachments ALTER COLUMN risk_reasons SET NOT NULL;

-- Check constraints.
ALTER TABLE public.accounts ADD CONSTRAINT accounts_signature_html_length_check CHECK (((signature_html IS NULL) OR (char_length(signature_html) <= 20000)));
ALTER TABLE public.address_aliases ADD CONSTRAINT address_aliases_address_check CHECK ((((email_address)::text = lower((email_address)::text)) AND ((email_address)::text ~ '^[a-z0-9._+-]{1,64}@[a-z0-9.-]+$'::text)));
ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_recovery_object_check CHECK (((recovery IS NULL) OR (jsonb_typeof(recovery) = 'object'::text)));
ALTER TABLE public.audit_events ADD CONSTRAINT audit_events_safe_metadata_object_check CHECK (((safe_metadata IS NULL) OR (jsonb_typeof(safe_metadata) = 'object'::text)));
ALTER TABLE public.contacts ADD CONSTRAINT contacts_address_check CHECK ((((normalized_address)::text <> ''::text) AND ((normalized_address)::text = lower((normalized_address)::text))));
ALTER TABLE public.contacts ADD CONSTRAINT contacts_counts_check CHECK (((sent_count >= 0) AND (received_count >= 0)));
ALTER TABLE public.delivery_attempts ADD CONSTRAINT delivery_attempts_integrity_check CHECK (((attempt_number > 0) AND (btrim((provider)::text) <> ''::text) AND (btrim(provider_idempotency_key) <> ''::text) AND (request_hash ~ '^[0-9a-f]{64}$'::text)));
ALTER TABLE public.dns_record_changes ADD CONSTRAINT dns_record_changes_before_check CHECK (((action = 'MODIFIED'::public."DnsRecordChangeAction") = (content_before IS NOT NULL)));
ALTER TABLE public.dns_record_changes ADD CONSTRAINT dns_record_changes_text_check CHECK ((((zone_id)::text <> ''::text) AND ((record_id)::text <> ''::text) AND ((type)::text <> ''::text) AND ((name)::text <> ''::text) AND (content_set <> ''::text)));
ALTER TABLE public.dns_record_changes ADD CONSTRAINT dns_record_changes_undo_check CHECK (((undone_at IS NULL) OR (action <> 'ADOPTED'::public."DnsRecordChangeAction")));
ALTER TABLE public.domain_auth_checks ADD CONSTRAINT domain_auth_checks_findings_check CHECK (((jsonb_typeof(findings) = 'array'::text) AND (jsonb_array_length(findings) <= 64)));
ALTER TABLE public.domain_auth_checks ADD CONSTRAINT domain_auth_checks_states_check CHECK ((((spf)::text = ANY ((ARRAY['GOOD'::character varying, 'ATTENTION'::character varying, 'PROBLEM'::character varying, 'UNKNOWN'::character varying, 'NOT_USED'::character varying])::text[])) AND ((dkim)::text = ANY ((ARRAY['GOOD'::character varying, 'ATTENTION'::character varying, 'PROBLEM'::character varying, 'UNKNOWN'::character varying, 'NOT_USED'::character varying])::text[])) AND ((dmarc)::text = ANY ((ARRAY['GOOD'::character varying, 'ATTENTION'::character varying, 'PROBLEM'::character varying, 'UNKNOWN'::character varying, 'NOT_USED'::character varying])::text[]))));
ALTER TABLE public.domain_dns_records ADD CONSTRAINT domain_dns_records_priority_check CHECK (((priority IS NULL) OR (priority >= 0)));
ALTER TABLE public.domain_dns_records ADD CONSTRAINT domain_dns_records_text_check CHECK ((((provider_record)::text <> ''::text) AND ((name)::text <> ''::text) AND ((type)::text <> ''::text) AND (value <> ''::text)));
ALTER TABLE public.domain_provider_setups ADD CONSTRAINT domain_provider_setups_provider_state_check CHECK ((jsonb_typeof(provider_state) = 'object'::text));
ALTER TABLE public.domain_provider_setups ADD CONSTRAINT domain_provider_setups_webhook_events_check CHECK (((cardinality(webhook_events) <= 32) AND (array_position(webhook_events, NULL::text) IS NULL)));
ALTER TABLE public.domains ADD CONSTRAINT domains_lifecycle_times_check CHECK ((((lifecycle <> 'ARCHIVED'::public."DomainLifecycle") OR (archived_at IS NOT NULL)) AND ((lifecycle <> 'DELETED'::public."DomainLifecycle") OR (deleted_at IS NOT NULL)) AND ((lifecycle <> 'RESTORING'::public."DomainLifecycle") OR (restore_started_at IS NOT NULL))));
ALTER TABLE public.draft_attachments ADD CONSTRAINT draft_attachments_filename_check CHECK ((length(btrim((filename)::text)) > 0));
ALTER TABLE public.draft_attachments ADD CONSTRAINT draft_attachments_ready_is_clean_check CHECK (((state <> ALL (ARRAY['READY'::public."DraftAttachmentState", 'SENT'::public."DraftAttachmentState"])) OR (scan_status = 'CLEAN'::public."AttachmentScanStatus")));
ALTER TABLE public.draft_attachments ADD CONSTRAINT draft_attachments_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text));
ALTER TABLE public.draft_attachments ADD CONSTRAINT draft_attachments_size_check CHECK (((size_bytes > 0) AND (size_bytes <= 25000000)));
ALTER TABLE public.draft_recipients ADD CONSTRAINT draft_recipients_address_check CHECK (((btrim(address) <> ''::text) AND (normalized_address = lower(btrim(address))) AND (ordinal >= 0)));
ALTER TABLE public.drafts ADD CONSTRAINT drafts_revision_check CHECK ((revision > 0));
ALTER TABLE public.inbound_receipts ADD CONSTRAINT inbound_receipts_source_check CHECK ((source = ANY (ARRAY['webhook'::text, 'reconciliation'::text])));
ALTER TABLE public.inbound_receipts ADD CONSTRAINT inbound_receipts_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'completed'::text, 'unmatched'::text, 'failed'::text, 'discarded'::text])));
ALTER TABLE public.jobs ADD CONSTRAINT jobs_attempts_check CHECK (((max_attempts >= 1) AND (max_attempts <= 100) AND ((attempt_count >= 0) AND (attempt_count <= max_attempts))));
ALTER TABLE public.jobs ADD CONSTRAINT jobs_completion_state_check CHECK (((status = ANY (ARRAY['SUCCEEDED'::public."JobStatus", 'CANCELLED'::public."JobStatus"])) = (completed_at IS NOT NULL)));
ALTER TABLE public.jobs ADD CONSTRAINT jobs_dead_letter_state_check CHECK (((status = 'DEAD_LETTER'::public."JobStatus") = ((dead_lettered_at IS NOT NULL) AND (dead_letter_reason IS NOT NULL))));
ALTER TABLE public.jobs ADD CONSTRAINT jobs_lease_state_check CHECK ((((status = 'RUNNING'::public."JobStatus") AND (lease_owner IS NOT NULL) AND (lease_expires_at IS NOT NULL)) OR ((status <> 'RUNNING'::public."JobStatus") AND (lease_owner IS NULL) AND (lease_expires_at IS NULL))));
ALTER TABLE public.jobs ADD CONSTRAINT jobs_payload_object_check CHECK ((jsonb_typeof(payload) = 'object'::text));
ALTER TABLE public.mailbox_items ADD CONSTRAINT mailbox_items_labels_bounded CHECK (((cardinality(labels) <= 24) AND (array_position(labels, ''::text) IS NULL)));
ALTER TABLE public.mailbox_items ADD CONSTRAINT mailbox_items_spam_reasons_check CHECK (((cardinality(spam_reasons) <= 32) AND (array_position(spam_reasons, NULL::text) IS NULL) AND (array_to_string(spam_reasons, ','::text) ~ '^[A-Z0-9_,]*$'::text)));
ALTER TABLE public.mailbox_items ADD CONSTRAINT mailbox_items_spam_verdict_check CHECK (((spam_verdict IS NULL) OR ((spam_verdict)::text = ANY ((ARRAY['SPAM'::character varying, 'HAM'::character varying])::text[]))));
ALTER TABLE public.mailbox_items ADD CONSTRAINT mailbox_items_trash_state_check CHECK ((((folder = 'TRASH'::public."MailboxFolder") AND (trashed_at IS NOT NULL)) OR ((folder <> 'TRASH'::public."MailboxFolder") AND (trashed_at IS NULL) AND (purge_eligible_at IS NULL) AND (purged_at IS NULL))));
ALTER TABLE public.message_attachments ADD CONSTRAINT message_attachments_integrity_check CHECK (((btrim(filename) <> ''::text) AND ((size_bytes IS NULL) OR (size_bytes >= 0)) AND ((sha256 IS NULL) OR (sha256 ~ '^[0-9a-f]{64}$'::text))));
ALTER TABLE public.message_attachments ADD CONSTRAINT message_attachments_part_ordinal_check CHECK (((part_ordinal IS NULL) OR (part_ordinal >= 0)));
ALTER TABLE public.message_attachments ADD CONSTRAINT message_attachments_risk_reasons_check CHECK (((risk_reasons <@ ARRAY['EXECUTABLE'::text, 'SCRIPT'::text, 'MACROS'::text, 'DISK_IMAGE'::text, 'DOUBLE_EXTENSION'::text, 'HIDDEN_CHARACTERS'::text, 'ARCHIVE_CONTAINS_RISKY'::text, 'ARCHIVE_ENCRYPTED'::text, 'ARCHIVE_UNINSPECTABLE'::text]) AND ((risk_checked_at IS NOT NULL) OR (cardinality(risk_reasons) = 0))));
ALTER TABLE public.message_recipients ADD CONSTRAINT message_recipients_address_check CHECK (((btrim(address) <> ''::text) AND (normalized_address = lower(btrim(address))) AND (ordinal >= 0)));
ALTER TABLE public.messages ADD CONSTRAINT messages_auth_results_check CHECK ((((spf_result IS NULL) OR ((spf_result)::text = ANY ((ARRAY['pass'::character varying, 'fail'::character varying, 'softfail'::character varying, 'neutral'::character varying, 'none'::character varying, 'temperror'::character varying, 'permerror'::character varying, 'policy'::character varying])::text[]))) AND ((dkim_result IS NULL) OR ((dkim_result)::text = ANY ((ARRAY['pass'::character varying, 'fail'::character varying, 'softfail'::character varying, 'neutral'::character varying, 'none'::character varying, 'temperror'::character varying, 'permerror'::character varying, 'policy'::character varying])::text[]))) AND ((dmarc_result IS NULL) OR ((dmarc_result)::text = ANY ((ARRAY['pass'::character varying, 'fail'::character varying, 'softfail'::character varying, 'neutral'::character varying, 'none'::character varying, 'temperror'::character varying, 'permerror'::character varying, 'policy'::character varying])::text[]))) AND ((auth_results_source IS NULL) OR ((auth_results_source)::text = ANY ((ARRAY['provider'::character varying, 'header'::character varying])::text[]))) AND ((auth_results_source IS NOT NULL) OR ((spf_result IS NULL) AND (dkim_result IS NULL) AND (dmarc_result IS NULL)))));
ALTER TABLE public.messages ADD CONSTRAINT messages_provider_identity_check CHECK (((provider_message_id IS NULL) OR ((provider IS NOT NULL) AND ((provider)::text <> ''::text))));
ALTER TABLE public.messages ADD CONSTRAINT messages_ready_state_check CHECK (((status <> 'READY'::public."MessageStatus") OR (ready_at IS NOT NULL)));
ALTER TABLE public.outbox_events ADD CONSTRAINT outbox_events_attempts_check CHECK (((max_attempts >= 1) AND (max_attempts <= 100) AND ((attempt_count >= 0) AND (attempt_count <= max_attempts))));
ALTER TABLE public.outbox_events ADD CONSTRAINT outbox_events_dead_letter_state_check CHECK (((status = 'DEAD_LETTER'::public."OutboxEventStatus") = ((dead_lettered_at IS NOT NULL) AND (dead_letter_reason IS NOT NULL))));
ALTER TABLE public.outbox_events ADD CONSTRAINT outbox_events_lease_state_check CHECK ((((status = 'RUNNING'::public."OutboxEventStatus") AND (lease_owner IS NOT NULL) AND (lease_expires_at IS NOT NULL)) OR ((status <> 'RUNNING'::public."OutboxEventStatus") AND (lease_owner IS NULL) AND (lease_expires_at IS NULL))));
ALTER TABLE public.outbox_events ADD CONSTRAINT outbox_events_payload_object_check CHECK ((jsonb_typeof(payload) = 'object'::text));
ALTER TABLE public.outbox_events ADD CONSTRAINT outbox_events_published_state_check CHECK (((status = 'PUBLISHED'::public."OutboxEventStatus") = (published_at IS NOT NULL)));
ALTER TABLE public.provider_connection_credentials ADD CONSTRAINT provider_connection_credentials_state_check CHECK ((((status = 'ACTIVE'::public."ProviderCredentialStatus") AND (vault_item_id IS NOT NULL) AND (retiring_at IS NULL) AND (retired_at IS NULL)) OR ((status = 'RETIRING'::public."ProviderCredentialStatus") AND (vault_item_id IS NOT NULL) AND (retiring_at IS NOT NULL) AND (retired_at IS NULL)) OR ((status = 'RETIRED'::public."ProviderCredentialStatus") AND (vault_item_id IS NULL) AND (retiring_at IS NOT NULL) AND (retired_at IS NOT NULL))));
ALTER TABLE public.provider_connections ADD CONSTRAINT provider_connections_capabilities_check CHECK (((capabilities <@ ARRAY['receiving'::text, 'sending'::text, 'domain_setup'::text]) AND (array_position(capabilities, NULL::text) IS NULL)));
ALTER TABLE public.provider_connections ADD CONSTRAINT provider_connections_name_check CHECK ((length(btrim((name)::text)) > 0));
ALTER TABLE public.provider_connections ADD CONSTRAINT provider_connections_provider_check CHECK (((provider)::text = ANY ((ARRAY['resend'::character varying, 'cloudflare'::character varying, 'ses'::character varying])::text[])));
ALTER TABLE public.provider_connections ADD CONSTRAINT provider_connections_state_check CHECK ((((status = 'ACTIVE'::public."ProviderConnectionStatus") AND (removed_at IS NULL)) OR ((status = 'REMOVED'::public."ProviderConnectionStatus") AND (removed_at IS NOT NULL) AND (NOT is_default))));
ALTER TABLE public.provider_mail_events ADD CONSTRAINT provider_mail_events_integrity_check CHECK (((btrim((provider)::text) <> ''::text) AND (btrim((provider_event_id)::text) <> ''::text) AND (btrim((provider_message_id)::text) <> ''::text) AND (btrim((event_type)::text) <> ''::text) AND (payload_hash ~ '^[0-9a-f]{64}$'::text)));
ALTER TABLE public.provider_mail_events ADD CONSTRAINT provider_mail_events_recipient_outcomes_check CHECK (((jsonb_typeof(recipient_outcomes) = 'array'::text) AND (jsonb_array_length(recipient_outcomes) <= 100)));
ALTER TABLE public.push_devices ADD CONSTRAINT push_devices_endpoint_hash_check CHECK ((endpoint_hash ~ '^[0-9a-f]{64}$'::text));
ALTER TABLE public.push_devices ADD CONSTRAINT push_devices_name_check CHECK ((length(btrim((name)::text)) > 0));
ALTER TABLE public.push_devices ADD CONSTRAINT push_devices_subscription_check CHECK ((((revoked_at IS NULL) AND (subscription_vault_item_id IS NOT NULL)) OR ((revoked_at IS NOT NULL) AND (subscription_vault_item_id IS NULL))));
ALTER TABLE public.routing_rules ADD CONSTRAINT routing_rules_action_check CHECK (
CASE action
    WHEN 'FORWARD'::public."RoutingAction" THEN ((account_id IS NOT NULL) AND (forward_to IS NOT NULL))
    WHEN 'REJECT'::public."RoutingAction" THEN ((account_id IS NULL) AND (forward_to IS NULL) AND (label IS NULL) AND (NOT skip_inbox))
    ELSE (forward_to IS NULL)
END);
ALTER TABLE public.routing_rules ADD CONSTRAINT routing_rules_position_check CHECK (("position" >= 0));
ALTER TABLE public.routing_rules ADD CONSTRAINT routing_rules_text_check CHECK ((((match_recipient IS NULL) OR ((match_recipient)::text ~ '^[a-z0-9._+*-]{1,130}$'::text)) AND ((match_from IS NULL) OR (btrim((match_from)::text) <> ''::text)) AND ((match_subject IS NULL) OR (btrim((match_subject)::text) <> ''::text)) AND ((forward_to IS NULL) OR ((forward_to)::text ~ '^[^@[:space:]<>",;]+@[^@[:space:]<>",;]+\.[^@[:space:]<>",;]+$'::text)) AND ((label IS NULL) OR (btrim((label)::text) <> ''::text))));
ALTER TABLE public.sender_reputations ADD CONSTRAINT sender_reputations_counts_check CHECK (((spam_count >= 0) AND (ham_count >= 0)));
ALTER TABLE public.sender_reputations ADD CONSTRAINT sender_reputations_kind_check CHECK (((kind)::text = ANY ((ARRAY['ADDRESS'::character varying, 'DOMAIN'::character varying])::text[])));
ALTER TABLE public.sender_reputations ADD CONSTRAINT sender_reputations_value_check CHECK ((((value)::text <> ''::text) AND ((value)::text = lower((value)::text)) AND (((kind)::text <> 'ADDRESS'::text) OR ((value)::text ~ '^[^@[:space:]]+@[^@[:space:]]+$'::text)) AND (((kind)::text <> 'DOMAIN'::text) OR ((value)::text ~ '^[a-z0-9.-]+$'::text))));
ALTER TABLE public.storage_objects ADD CONSTRAINT storage_objects_integrity_check CHECK (((btrim((bucket)::text) <> ''::text) AND (btrim(object_key) <> ''::text) AND ((size_bytes IS NULL) OR (size_bytes >= 0)) AND ((sha256 IS NULL) OR (sha256 ~ '^[0-9a-f]{64}$'::text)) AND (((kind = 'ATTACHMENT'::public."StorageObjectKind") AND (attachment_id IS NOT NULL)) OR ((kind <> 'ATTACHMENT'::public."StorageObjectKind") AND (attachment_id IS NULL)))));
ALTER TABLE public.suppressed_addresses ADD CONSTRAINT suppressed_addresses_address_check CHECK ((((address)::text = lower((address)::text)) AND ((address)::text ~ '^[^@[:space:]<>]+@[^@[:space:]<>]+$'::text)));
ALTER TABLE public.suppressed_addresses ADD CONSTRAINT suppressed_addresses_detail_code_check CHECK (((detail_code IS NULL) OR ((detail_code)::text ~ '^[A-Za-z0-9_.-]{1,64}$'::text)));
ALTER TABLE public.suppressed_addresses ADD CONSTRAINT suppressed_addresses_provider_check CHECK (((provider IS NULL) OR ((provider)::text = ANY ((ARRAY['resend'::character varying, 'cloudflare'::character varying, 'ses'::character varying])::text[]))));
ALTER TABLE public.suppressed_addresses ADD CONSTRAINT suppressed_addresses_reason_check CHECK (((reason)::text = ANY ((ARRAY['BOUNCE'::character varying, 'COMPLAINT'::character varying])::text[])));
ALTER TABLE public.trusted_senders ADD CONSTRAINT trusted_senders_address_check CHECK ((((address)::text = lower((address)::text)) AND ((address)::text ~ '^[^@\s<>]+@[^@\s<>]+$'::text)));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_auth_tag_check CHECK ((octet_length(auth_tag) = 16));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_ciphertext_check CHECK ((octet_length(ciphertext) > 0));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_key_version_check CHECK ((key_version > 0));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_nonce_check CHECK ((octet_length(nonce) = 12));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_wrapped_data_key_auth_tag_check CHECK ((octet_length(wrapped_data_key_auth_tag) = 16));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_wrapped_data_key_check CHECK ((octet_length(wrapped_data_key) = 32));
ALTER TABLE public.vault_items ADD CONSTRAINT vault_items_wrapped_data_key_nonce_check CHECK ((octet_length(wrapped_data_key_nonce) = 12));

-- Partial indexes.
DROP INDEX public.idx_messages_delivered_rfc_message;
CREATE INDEX idx_messages_delivered_rfc_message ON public.messages USING btree (delivered_rfc_message_id) WHERE (delivered_rfc_message_id IS NOT NULL);
CREATE INDEX idx_mailbox_items_account_created ON public.mailbox_items USING btree (account_id, created_at DESC, id DESC) WHERE (purged_at IS NULL);
CREATE INDEX idx_mailbox_items_folder_created ON public.mailbox_items USING btree (folder, created_at DESC, id DESC) WHERE (purged_at IS NULL);
CREATE INDEX idx_mailbox_items_starred ON public.mailbox_items USING btree (created_at DESC, id DESC) WHERE (is_starred AND (purged_at IS NULL));
CREATE INDEX idx_message_attachments_risk_unchecked ON public.message_attachments USING btree (created_at) WHERE (risk_checked_at IS NULL);
CREATE INDEX idx_messages_search_document ON public.messages USING gin (search_document);
CREATE INDEX idx_push_devices_live ON public.push_devices USING btree (created_at) WHERE (revoked_at IS NULL);
CREATE INDEX idx_storage_objects_raw_checksum ON public.storage_objects USING btree (sha256) WHERE (kind = 'RAW_SOURCE'::public."StorageObjectKind");
CREATE INDEX idx_sessions_live ON public.sessions USING btree (last_seen_at) WHERE (revoked_at IS NULL);
CREATE UNIQUE INDEX uq_accounts_routable_address ON public.accounts USING btree (email_address) WHERE ((deleted_at IS NULL) AND (archived_at IS NULL));
CREATE UNIQUE INDEX uq_domain_provider_setups_provider_domain ON public.domain_provider_setups USING btree (connection_id, provider_domain_id) WHERE (archived_at IS NULL);
CREATE UNIQUE INDEX uq_domains_live_name ON public.domains USING btree (name) WHERE (lifecycle = ANY (ARRAY['ACTIVE'::public."DomainLifecycle", 'ARCHIVING'::public."DomainLifecycle", 'RESTORING'::public."DomainLifecycle"]));
CREATE UNIQUE INDEX uq_messages_provider_message ON public.messages USING btree (provider, provider_message_id) WHERE (provider_message_id IS NOT NULL);
CREATE UNIQUE INDEX uq_provider_connection_credentials_active ON public.provider_connection_credentials USING btree (connection_id) WHERE (status = 'ACTIVE'::public."ProviderCredentialStatus");
CREATE UNIQUE INDEX uq_provider_connections_default ON public.provider_connections USING btree (provider) WHERE is_default;
CREATE UNIQUE INDEX uq_provider_connections_live_name ON public.provider_connections USING btree (lower((name)::text)) WHERE (status = 'ACTIVE'::public."ProviderConnectionStatus");
CREATE UNIQUE INDEX uq_push_devices_live_endpoint ON public.push_devices USING btree (endpoint_hash) WHERE (revoked_at IS NULL);

-- Session checks.
ALTER TABLE public.sessions ADD CONSTRAINT sessions_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text));
ALTER TABLE public.sessions ADD CONSTRAINT sessions_fingerprint_check CHECK ((access_key_fingerprint ~ '^[0-9a-f]{64}$'::text));
ALTER TABLE public.sessions ADD CONSTRAINT sessions_lifetime_check CHECK ((expires_at > created_at));

-- ---------------------------------------------------------------------------
-- Functions and triggers
-- ---------------------------------------------------------------------------

CREATE SCHEMA private;

-- Live updates: a content-free "mailbox" notice on the batmail_live channel,
-- sent when the transaction commits (Postgres folds repeats into one).
CREATE FUNCTION private.notify_mailbox_changed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  PERFORM pg_catalog.pg_notify('batmail_live', 'mailbox');
  RETURN NULL;
END
$$;

CREATE FUNCTION private.check_domain_connections() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  receiving_provider TEXT;
  sending_provider TEXT;
BEGIN
  IF NEW.receiving_connection_id IS NOT NULL THEN
    SELECT provider INTO receiving_provider
    FROM public.provider_connections
    WHERE id = NEW.receiving_connection_id
      AND status = 'ACTIVE';
    IF receiving_provider IS NULL THEN
      RAISE EXCEPTION 'Domain receiving connection is not active';
    END IF;
  END IF;
  IF NEW.sending_connection_id IS NOT NULL THEN
    SELECT provider INTO sending_provider
    FROM public.provider_connections
    WHERE id = NEW.sending_connection_id
      AND status = 'ACTIVE';
    IF sending_provider IS NULL THEN
      RAISE EXCEPTION 'Domain sending connection is not active';
    END IF;
  END IF;
  IF receiving_provider IS NOT NULL
    AND receiving_provider = sending_provider
    AND NEW.receiving_connection_id <> NEW.sending_connection_id
  THEN
    RAISE EXCEPTION 'Domain uses two connections of one provider';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.check_routing_names() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF TG_TABLE_NAME = 'address_aliases' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.accounts a JOIN public.domains d ON d.id = a.domain_id
       WHERE a.id = NEW.account_id AND a.domain_id = NEW.domain_id
         AND split_part(NEW.email_address, '@', 2) = lower(d.name)
    ) THEN
      RAISE EXCEPTION 'An alias belongs to its address''s domain' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.accounts a
       WHERE a.domain_id = NEW.domain_id
         AND lower(a.email_address) = NEW.email_address
         AND a.deleted_at IS NULL AND a.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'That name is an address already' USING ERRCODE = 'unique_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'accounts' THEN
    IF NEW.deleted_at IS NULL AND NEW.archived_at IS NULL AND EXISTS (
      SELECT 1 FROM public.address_aliases x
       WHERE x.domain_id = NEW.domain_id
         AND x.email_address = lower(NEW.email_address)
    ) THEN
      RAISE EXCEPTION 'That name is an alias already' USING ERRCODE = 'unique_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'domains' THEN
    IF NEW.catch_all_account_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.accounts a
       WHERE a.id = NEW.catch_all_account_id AND a.domain_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'A catch-all address belongs to its domain' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'routing_rules' THEN
    IF NEW.account_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.accounts a
       WHERE a.id = NEW.account_id AND a.domain_id = NEW.domain_id
    ) THEN
      RAISE EXCEPTION 'A rule''s address belongs to its domain' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION private.contact_address_ok(address text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $_$
  SELECT address IS NOT NULL
    AND char_length(address) BETWEEN 3 AND 320
    AND address ~ '^[^@[:space:]<>",;]+@[^@[:space:]<>",;]+$'
$_$;

CREATE FUNCTION private.count_contact(target_account uuid, raw_address text, raw_name text, sent boolean, at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  clean_address TEXT := btrim(raw_address);
  clean_name TEXT := nullif(left(btrim(regexp_replace(coalesce(raw_name, ''), '[[:cntrl:]]+', ' ', 'g')), 200), '');
BEGIN
  IF NOT private.contact_address_ok(clean_address) THEN
    RETURN;
  END IF;
  -- A name that is just the address says nothing.
  IF lower(clean_name) = lower(clean_address) THEN
    clean_name := NULL;
  END IF;
  INSERT INTO public.contacts AS c
    (account_id, normalized_address, address, display_name,
     sent_count, received_count, last_sent_at, last_received_at)
  VALUES
    (target_account, lower(clean_address), clean_address, clean_name,
     CASE WHEN sent THEN 1 ELSE 0 END, CASE WHEN sent THEN 0 ELSE 1 END,
     CASE WHEN sent THEN at END, CASE WHEN sent THEN NULL ELSE at END)
  ON CONFLICT (account_id, normalized_address) DO UPDATE SET
    sent_count = c.sent_count + EXCLUDED.sent_count,
    received_count = c.received_count + EXCLUDED.received_count,
    last_sent_at = GREATEST(c.last_sent_at, EXCLUDED.last_sent_at),
    last_received_at = GREATEST(c.last_received_at, EXCLUDED.last_received_at),
    -- The latest spelling and name win, but a known name isn't lost to a
    -- bare address.
    address = EXCLUDED.address,
    display_name = coalesce(EXCLUDED.display_name, c.display_name),
    updated_at = now();
END;
$$;

CREATE FUNCTION private.count_inbound_contact(target_account uuid, from_address text, from_name text, at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $_$
DECLARE
  parts TEXT[] := regexp_match(coalesce(from_address, ''), '^(.*)<([^<>]+)>[[:space:]]*$');
  name TEXT := from_name;
BEGIN
  IF parts IS NULL THEN
    PERFORM private.count_contact(target_account, from_address, from_name, false, at);
    RETURN;
  END IF;
  IF name IS NULL THEN
    name := btrim(parts[1]);
    IF name ~ '^".*"$' THEN
      name := replace(replace(substr(name, 2, char_length(name) - 2), '\"', '"'), '\\', '\');
    END IF;
    name := nullif(btrim(name), '');
  END IF;
  PERFORM private.count_contact(target_account, parts[2], name, false, at);
END;
$_$;

CREATE FUNCTION private.count_mailbox_item_contact_on_leaving_spam() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  message RECORD;
BEGIN
  IF OLD.contact_counted
     OR OLD.folder::text <> 'SPAM'
     OR NEW.folder::text NOT IN ('INBOX', 'ARCHIVE') THEN
    RETURN NEW;
  END IF;
  SELECT m.direction, m.from_address, m.from_name, coalesce(m.provider_timestamp, m.created_at) AS at
    INTO message
    FROM public.messages m
   WHERE m.id = NEW.message_id;
  IF FOUND AND message.direction = 'INBOUND' THEN
    PERFORM private.count_inbound_contact(
      NEW.account_id, message.from_address, message.from_name, message.at
    );
  END IF;
  NEW.contact_counted := true;
  RETURN NEW;
END;
$$;

CREATE FUNCTION private.count_mailbox_item_contacts() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  message RECORD;
  recipient RECORD;
BEGIN
  IF NOT NEW.contact_counted THEN
    RETURN NULL;
  END IF;
  SELECT m.direction, m.from_address, m.from_name, coalesce(m.provider_timestamp, m.created_at) AS at
    INTO message
    FROM public.messages m
   WHERE m.id = NEW.message_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF message.direction = 'OUTBOUND' AND NEW.folder = 'SENT' THEN
    FOR recipient IN
      SELECT r.address, r.display_name
        FROM public.message_recipients r
       WHERE r.message_id = NEW.message_id
         AND r.type IN ('TO', 'CC', 'BCC')
       ORDER BY r.type, r.ordinal
    LOOP
      PERFORM private.count_contact(
        NEW.account_id, recipient.address, recipient.display_name, true, message.at
      );
    END LOOP;
  ELSIF message.direction = 'INBOUND' THEN
    PERFORM private.count_inbound_contact(
      NEW.account_id, message.from_address, message.from_name, message.at
    );
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION private.decide_mailbox_item_contact() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  NEW.contact_counted := NEW.folder::text <> 'SPAM';
  RETURN NEW;
END;
$$;

CREATE FUNCTION private.enforce_deleted_domain_final() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF OLD.lifecycle = 'DELETED' AND NEW.lifecycle <> 'DELETED' THEN
    RAISE EXCEPTION 'a deleted domain cannot change state'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.enforce_frozen_message_child() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
  target_message UUID;
  target_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_message := OLD.message_id;
  ELSE
    target_message := NEW.message_id;
  END IF;

  SELECT status::text INTO target_status
  FROM public.messages
  WHERE id = target_message;

  IF target_status IS NULL OR target_status = 'STAGING' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF target_status = 'PURGED' THEN
    IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'message_recipients' THEN
      RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'message_attachments'
      AND NEW.message_id = OLD.message_id
      AND NEW.provider_attachment_id IS NOT DISTINCT FROM OLD.provider_attachment_id
      AND NEW.disposition IS NOT DISTINCT FROM OLD.disposition
      AND NEW.filename = 'attachment'
      AND NEW.declared_content_type IS NULL
      AND NEW.content_id IS NULL
    THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'Ready message content is immutable';
END
$$;

CREATE FUNCTION private.enforce_frozen_message_content() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
DECLARE
  erasing BOOLEAN := NEW.status = 'PURGED' AND OLD.status IN ('PURGE_PENDING', 'PURGED');
BEGIN
  IF OLD.direction IS DISTINCT FROM NEW.direction
    OR OLD.sending_account_id IS DISTINCT FROM NEW.sending_account_id
    OR OLD.in_reply_to IS DISTINCT FROM NEW.in_reply_to
    OR OLD.references IS DISTINCT FROM NEW.references
    OR OLD.content_frozen_at IS DISTINCT FROM NEW.content_frozen_at
    OR OLD.spf_result IS DISTINCT FROM NEW.spf_result
    OR OLD.dkim_result IS DISTINCT FROM NEW.dkim_result
    OR OLD.dmarc_result IS DISTINCT FROM NEW.dmarc_result
    OR OLD.auth_results_source IS DISTINCT FROM NEW.auth_results_source
    OR (OLD.from_address IS DISTINCT FROM NEW.from_address AND NOT (erasing AND NEW.from_address = ''))
    OR (OLD.from_name IS DISTINCT FROM NEW.from_name AND NOT (erasing AND NEW.from_name IS NULL))
    OR (OLD.subject IS DISTINCT FROM NEW.subject AND NOT (erasing AND NEW.subject IS NULL))
    OR (OLD.text_body IS DISTINCT FROM NEW.text_body AND NOT (erasing AND NEW.text_body IS NULL))
    OR (OLD.headers IS DISTINCT FROM NEW.headers AND NOT (erasing AND NEW.headers IS NULL))
  THEN
    RAISE EXCEPTION 'Message content is immutable';
  END IF;

  IF OLD.delivered_rfc_message_id IS NOT NULL
    AND OLD.delivered_rfc_message_id IS DISTINCT FROM NEW.delivered_rfc_message_id
  THEN
    RAISE EXCEPTION 'A delivered Message-ID is immutable';
  END IF;

  -- The copy itself (its Message-ID is the sent message's delivered id),
  -- or another message of a thread the copy is still in. The merge moves
  -- the copy last, so the second rule holds for every other row whatever
  -- order the rows are updated in.
  IF OLD.status <> 'STAGING' AND OLD.thread_id IS DISTINCT FROM NEW.thread_id
    AND NOT EXISTS (
      SELECT 1
      FROM public.messages sent
      WHERE sent.thread_id = NEW.thread_id
        AND sent.direction = 'OUTBOUND'
        AND sent.delivered_rfc_message_id IS NOT NULL
        AND (
          (NEW.direction = 'INBOUND' AND NEW.rfc_message_id = sent.delivered_rfc_message_id)
          OR EXISTS (
            SELECT 1 FROM public.messages copy
            WHERE copy.rfc_message_id = sent.delivered_rfc_message_id
              AND copy.direction = 'INBOUND'
              AND copy.thread_id = OLD.thread_id
          )
        )
    )
  THEN
    RAISE EXCEPTION 'Ready message threading is immutable';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION private.enforce_message_client_idempotency() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF OLD.client_idempotency_key IS DISTINCT FROM NEW.client_idempotency_key THEN
    RAISE EXCEPTION 'Message client idempotency identity is immutable';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.enforce_provider_credential_lifecycle() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Provider credential history is retained';
  END IF;

  IF OLD.connection_id IS DISTINCT FROM NEW.connection_id
    OR OLD.verified_at IS DISTINCT FROM NEW.verified_at
    OR OLD.activated_at IS DISTINCT FROM NEW.activated_at
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'Provider credential identity is immutable';
  END IF;

  IF OLD.status = 'ACTIVE' AND NEW.status = 'RETIRING'
    AND OLD.vault_item_id = NEW.vault_item_id
    AND OLD.retiring_at IS NULL
    AND NEW.retiring_at IS NOT NULL
    AND NEW.retired_at IS NULL
  THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'RETIRING' AND NEW.status = 'RETIRED'
    AND OLD.vault_item_id IS NOT NULL
    AND NEW.vault_item_id IS NULL
    AND NEW.retiring_at = OLD.retiring_at
    AND OLD.retired_at IS NULL
    AND NEW.retired_at IS NOT NULL
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid provider credential transition';
END
$$;

CREATE FUNCTION private.mail_search_address_text(address text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO ''
    AS $$
  SELECT CASE
    WHEN address IS NULL OR address = '' THEN ''
    ELSE address || ' ' || split_part(address, '@', 1) || ' ' || split_part(address, '@', 2)
      || ' ' || regexp_replace(address, '[^[:alnum:]]+', ' ', 'g')
  END
$$;

CREATE FUNCTION private.maintain_message_search_document() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.status = 'READY' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'READY') THEN
    NEW.search_document := private.message_search_document(
      NEW.id, NEW.subject, NEW.from_name, NEW.from_address, NEW.text_body
    );
  ELSIF NEW.status <> 'READY' THEN
    NEW.search_document := NULL;
  ELSE
    NEW.search_document := OLD.search_document;
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.merge_sent_copy_threads(sent_message uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  sent_thread UUID;
  delivered TEXT;
  old_thread UUID;
  changed INTEGER;
  moved INTEGER := 0;
BEGIN
  SELECT thread_id, delivered_rfc_message_id INTO sent_thread, delivered
  FROM public.messages
  WHERE id = sent_message AND direction = 'OUTBOUND';
  IF delivered IS NULL THEN
    RETURN 0;
  END IF;

  FOR old_thread IN
    SELECT DISTINCT thread_id FROM public.messages
    WHERE rfc_message_id = delivered
      AND direction = 'INBOUND'
      AND thread_id <> sent_thread
  LOOP
    -- Everything but the copy first, while the copy still marks the thread,
    -- then the copy.
    UPDATE public.messages SET thread_id = sent_thread
    WHERE thread_id = old_thread
      AND rfc_message_id IS DISTINCT FROM delivered;
    GET DIAGNOSTICS changed = ROW_COUNT;
    moved := moved + changed;
    UPDATE public.messages SET thread_id = sent_thread
    WHERE thread_id = old_thread;
    GET DIAGNOSTICS changed = ROW_COUNT;
    moved := moved + changed;
    UPDATE public.drafts SET thread_id = sent_thread
    WHERE thread_id = old_thread;
    DELETE FROM public.threads WHERE id = old_thread;
  END LOOP;
  RETURN moved;
END
$$;

CREATE FUNCTION private.message_search_document(target_message uuid, subject text, from_name text, from_address text, text_body text) RETURNS tsvector
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  SELECT
    setweight(to_tsvector('simple'::regconfig, coalesce(subject, '')), 'A')
    || setweight(to_tsvector('simple'::regconfig,
         coalesce(from_name, '') || ' ' || private.mail_search_address_text(from_address)), 'B')
    || setweight(to_tsvector('simple'::regconfig, coalesce((
         SELECT string_agg(coalesce(r.display_name, '') || ' ' || private.mail_search_address_text(r.address), ' ')
         FROM public.message_recipients r
         WHERE r.message_id = target_message
           AND r.type <> 'REPLY_TO'
       ), '')), 'C')
    || setweight(to_tsvector('simple'::regconfig, coalesce((
         SELECT string_agg(a.filename || ' ' || regexp_replace(a.filename, '[^[:alnum:]]+', ' ', 'g'), ' ')
         FROM public.message_attachments a
         WHERE a.message_id = target_message
       ), '')), 'C')
    || setweight(to_tsvector('simple'::regconfig, left(coalesce(text_body, ''), 100000)), 'D')
$$;

CREATE FUNCTION private.prevent_audit_event_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Audit events are append-only';
END;
$$;

CREATE FUNCTION private.prevent_removing_used_connection() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.status = 'REMOVED' AND OLD.status <> 'REMOVED' AND (
    EXISTS (
      SELECT 1 FROM public.domains
      WHERE (receiving_connection_id = NEW.id OR sending_connection_id = NEW.id)
    )
    OR EXISTS (
      SELECT 1 FROM public.domain_provider_setups
      WHERE connection_id = NEW.id
        AND (
          provider_state ? 'keepReceiving'
          OR provider_state ? 'keepSending'
          OR (
            jsonb_typeof(provider_state -> 'drainUntil') = 'string'
            AND (provider_state ->> 'drainUntil')::timestamptz > CURRENT_TIMESTAMP
          )
        )
    )
  ) THEN
    RAISE EXCEPTION 'Provider connection is used by a domain';
  END IF;
  IF OLD.status = 'REMOVED' AND NEW.status <> 'REMOVED' THEN
    RAISE EXCEPTION 'A removed provider connection stays removed';
  END IF;
  IF OLD.provider IS DISTINCT FROM NEW.provider
  THEN
    RAISE EXCEPTION 'Provider connection identity is immutable';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.prevent_vault_item_purpose_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.purpose IS DISTINCT FROM OLD.purpose THEN
    RAISE EXCEPTION 'Vault item purpose is immutable';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION private.require_provider_credential_vault_purpose() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  connection_provider TEXT;
  expected public."VaultSecretPurpose";
BEGIN
  IF NEW.vault_item_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT provider INTO connection_provider
  FROM public.provider_connections
  WHERE id = NEW.connection_id;
  expected := CASE connection_provider
    WHEN 'resend' THEN 'DOMAIN_RESEND_API_KEY'::public."VaultSecretPurpose"
    WHEN 'cloudflare' THEN 'PROVIDER_CLOUDFLARE_CREDENTIAL'::public."VaultSecretPurpose"
    WHEN 'ses' THEN 'PROVIDER_SES_CREDENTIAL'::public."VaultSecretPurpose"
  END;
  IF expected IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.vault_items
    WHERE id = NEW.vault_item_id
      AND purpose = expected
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Provider credential vault purpose mismatch';
END
$$;

CREATE FUNCTION private.require_push_subscription_vault_purpose() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NEW.subscription_vault_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.vault_items
    WHERE id = NEW.subscription_vault_item_id
      AND purpose = 'PUSH_SUBSCRIPTION'
  ) THEN
    RAISE EXCEPTION 'Push device subscription vault purpose mismatch';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION private.require_setup_webhook_secret_purpose() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  expected public."VaultSecretPurpose";
BEGIN
  IF NEW.webhook_secret_vault_item_id IS NULL THEN
    RETURN NEW;
  END IF;
  expected := CASE NEW.provider
    WHEN 'resend' THEN 'DOMAIN_RESEND_WEBHOOK_SECRET'::public."VaultSecretPurpose"
    WHEN 'cloudflare' THEN 'DOMAIN_RELAY_SIGNING_SECRET'::public."VaultSecretPurpose"
  END;
  IF expected IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.vault_items
    WHERE id = NEW.webhook_secret_vault_item_id
      AND purpose = expected
  ) THEN
    RAISE EXCEPTION 'Domain provider setup webhook vault purpose mismatch';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER accounts_check_alias_names BEFORE INSERT OR UPDATE OF email_address, deleted_at, archived_at ON public.accounts FOR EACH ROW EXECUTE FUNCTION private.check_routing_names();

CREATE TRIGGER address_aliases_check_names BEFORE INSERT OR UPDATE ON public.address_aliases FOR EACH ROW EXECUTE FUNCTION private.check_routing_names();

CREATE TRIGGER audit_events_prevent_update_delete BEFORE DELETE OR UPDATE ON public.audit_events FOR EACH ROW EXECUTE FUNCTION private.prevent_audit_event_mutation();

CREATE TRIGGER domain_provider_setups_webhook_secret_purpose BEFORE INSERT OR UPDATE OF provider, webhook_secret_vault_item_id ON public.domain_provider_setups FOR EACH ROW EXECUTE FUNCTION private.require_setup_webhook_secret_purpose();

CREATE TRIGGER domains_check_catch_all BEFORE INSERT OR UPDATE OF catch_all_account_id ON public.domains FOR EACH ROW EXECUTE FUNCTION private.check_routing_names();

CREATE TRIGGER domains_check_connections BEFORE INSERT OR UPDATE OF receiving_connection_id, sending_connection_id ON public.domains FOR EACH ROW EXECUTE FUNCTION private.check_domain_connections();

CREATE TRIGGER domains_deleted_final BEFORE UPDATE OF lifecycle ON public.domains FOR EACH ROW EXECUTE FUNCTION private.enforce_deleted_domain_final();

CREATE TRIGGER mailbox_items_count_contact_leaving_spam BEFORE UPDATE OF folder ON public.mailbox_items FOR EACH ROW EXECUTE FUNCTION private.count_mailbox_item_contact_on_leaving_spam();

CREATE TRIGGER mailbox_items_count_contacts AFTER INSERT ON public.mailbox_items FOR EACH ROW EXECUTE FUNCTION private.count_mailbox_item_contacts();

CREATE TRIGGER mailbox_items_decide_contact BEFORE INSERT ON public.mailbox_items FOR EACH ROW EXECUTE FUNCTION private.decide_mailbox_item_contact();

CREATE TRIGGER message_attachments_enforce_frozen_content BEFORE INSERT OR DELETE OR UPDATE OF message_id, provider_attachment_id, filename, declared_content_type, disposition, content_id ON public.message_attachments FOR EACH ROW EXECUTE FUNCTION private.enforce_frozen_message_child();

CREATE TRIGGER message_recipients_enforce_frozen_content BEFORE INSERT OR DELETE OR UPDATE ON public.message_recipients FOR EACH ROW EXECUTE FUNCTION private.enforce_frozen_message_child();

CREATE TRIGGER messages_enforce_client_idempotency BEFORE UPDATE OF client_idempotency_key ON public.messages FOR EACH ROW EXECUTE FUNCTION private.enforce_message_client_idempotency();

CREATE TRIGGER messages_enforce_frozen_content BEFORE UPDATE ON public.messages FOR EACH ROW EXECUTE FUNCTION private.enforce_frozen_message_content();

CREATE TRIGGER messages_search_document BEFORE INSERT OR UPDATE ON public.messages FOR EACH ROW EXECUTE FUNCTION private.maintain_message_search_document();

CREATE TRIGGER provider_connection_credentials_enforce_lifecycle BEFORE DELETE OR UPDATE ON public.provider_connection_credentials FOR EACH ROW EXECUTE FUNCTION private.enforce_provider_credential_lifecycle();

CREATE TRIGGER provider_connection_credentials_require_vault_purpose BEFORE INSERT OR UPDATE OF connection_id, vault_item_id ON public.provider_connection_credentials FOR EACH ROW EXECUTE FUNCTION private.require_provider_credential_vault_purpose();

CREATE TRIGGER provider_connections_guard BEFORE UPDATE ON public.provider_connections FOR EACH ROW EXECUTE FUNCTION private.prevent_removing_used_connection();

CREATE TRIGGER push_devices_subscription_vault_purpose BEFORE INSERT OR UPDATE OF subscription_vault_item_id ON public.push_devices FOR EACH ROW EXECUTE FUNCTION private.require_push_subscription_vault_purpose();

CREATE TRIGGER routing_rules_check_account BEFORE INSERT OR UPDATE ON public.routing_rules FOR EACH ROW EXECUTE FUNCTION private.check_routing_names();

CREATE TRIGGER vault_items_prevent_purpose_change BEFORE UPDATE OF purpose ON public.vault_items FOR EACH ROW EXECUTE FUNCTION private.prevent_vault_item_purpose_change();

CREATE TRIGGER mailbox_items_notify_change AFTER INSERT OR DELETE OR UPDATE ON public.mailbox_items FOR EACH STATEMENT EXECUTE FUNCTION private.notify_mailbox_changed();
CREATE TRIGGER messages_notify_acceptance AFTER UPDATE OF provider_message_id ON public.messages FOR EACH ROW WHEN ((old.provider_message_id IS DISTINCT FROM new.provider_message_id)) EXECUTE FUNCTION private.notify_mailbox_changed();

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

GRANT USAGE ON SCHEMA public TO batmail_web, batmail_worker;
GRANT USAGE ON SCHEMA private TO batmail_web, batmail_worker;

-- Functions run only from triggers, except the thread merge.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'private'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION private.merge_sent_copy_threads(uuid) TO batmail_web, batmail_worker;

-- The web app.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.accounts, public.address_aliases, public.delivery_attempts, public.domain_auth_checks,
  public.domain_dns_records, public.domain_provider_setups, public.domains, public.draft_recipients,
  public.drafts, public.inbound_receipts, public.jobs, public.mailbox_items, public.message_attachments,
  public.message_recipients, public.messages, public.outbox_events, public.provider_mail_events,
  public.routing_rules, public.sender_reputations, public.storage_objects, public.suppressed_addresses,
  public.threads, public.vault_items
  TO batmail_web;
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.dns_record_changes, public.draft_attachments, public.provider_connection_credentials,
  public.provider_connections, public.push_devices, public.sessions
  TO batmail_web;
GRANT SELECT, INSERT ON TABLE public.audit_events TO batmail_web;
GRANT SELECT, DELETE ON TABLE public.contacts TO batmail_web;
GRANT SELECT, INSERT, DELETE ON TABLE public.trusted_senders TO batmail_web;

-- The worker.
GRANT SELECT ON TABLE
  public.accounts, public.address_aliases, public.contacts, public.domain_dns_records,
  public.domain_provider_setups, public.domains, public.drafts, public.provider_connection_credentials,
  public.provider_connections, public.routing_rules, public.sender_reputations
  TO batmail_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.delivery_attempts, public.domain_auth_checks, public.inbound_receipts, public.jobs,
  public.mailbox_items, public.message_attachments, public.messages, public.outbox_events,
  public.storage_objects, public.threads
  TO batmail_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.message_recipients TO batmail_worker;
GRANT SELECT, UPDATE ON TABLE public.draft_attachments, public.push_devices TO batmail_worker;
GRANT SELECT, INSERT ON TABLE public.provider_mail_events, public.suppressed_addresses TO batmail_worker;
GRANT UPDATE (delivery_attempt_id) ON TABLE public.provider_mail_events TO batmail_worker;
GRANT UPDATE (webhook_status), UPDATE (webhook_last_valid_at) ON TABLE public.domain_provider_setups TO batmail_worker;
GRANT INSERT ON TABLE public.audit_events TO batmail_worker;
GRANT SELECT (id) ON TABLE public.audit_events TO batmail_worker;
GRANT SELECT, DELETE ON TABLE public.vault_items TO batmail_worker;

-- Row-level security narrows the worker on three tables; the web app sees
-- every row. The owner (the migration login) is not subject to it.
ALTER TABLE public.vault_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_mail_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.domain_provider_setups ENABLE ROW LEVEL SECURITY;

CREATE POLICY batmail_web_all ON public.vault_items TO batmail_web USING (true) WITH CHECK (true);
CREATE POLICY batmail_web_all ON public.provider_mail_events TO batmail_web USING (true) WITH CHECK (true);
CREATE POLICY batmail_web_all ON public.domain_provider_setups TO batmail_web USING (true) WITH CHECK (true);

-- The worker reads only the secrets it sends and receives with, and removes
-- only a dead push subscription.
CREATE POLICY batmail_worker_select ON public.vault_items FOR SELECT TO batmail_worker USING ((purpose = ANY (ARRAY['DOMAIN_RESEND_API_KEY'::public."VaultSecretPurpose", 'PROVIDER_CLOUDFLARE_CREDENTIAL'::public."VaultSecretPurpose", 'PROVIDER_SES_CREDENTIAL'::public."VaultSecretPurpose", 'PUSH_SUBSCRIPTION'::public."VaultSecretPurpose"])));
CREATE POLICY batmail_worker_delete_push_subscription ON public.vault_items FOR DELETE TO batmail_worker USING ((purpose = 'PUSH_SUBSCRIPTION'::public."VaultSecretPurpose"));
-- Provider events: recorded, read, and attached to a delivery once.
CREATE POLICY batmail_worker_select ON public.provider_mail_events FOR SELECT TO batmail_worker USING (true);
CREATE POLICY batmail_worker_insert ON public.provider_mail_events FOR INSERT TO batmail_worker WITH CHECK (true);
CREATE POLICY batmail_worker_attach_unmatched ON public.provider_mail_events FOR UPDATE TO batmail_worker USING ((delivery_attempt_id IS NULL)) WITH CHECK ((delivery_attempt_id IS NOT NULL));
-- Domain setups: read all; record notice-queue state on SES setups only.
CREATE POLICY batmail_worker_select ON public.domain_provider_setups FOR SELECT TO batmail_worker USING (true);
CREATE POLICY batmail_worker_record_notices ON public.domain_provider_setups FOR UPDATE TO batmail_worker USING (((provider)::text = 'ses'::text)) WITH CHECK (((provider)::text = 'ses'::text));

-- ---------------------------------------------------------------------------
-- Planner statistics
-- ---------------------------------------------------------------------------

-- An install has a handful of domains and addresses, too few changes for
-- autovacuum's default threshold (50 rows) to ever analyze them. Without
-- statistics the planner guesses they are large and scans every mailbox
-- item for a search; any change analyzes them instead.
ALTER TABLE public.domains SET (autovacuum_analyze_threshold = 1);
ALTER TABLE public.accounts SET (autovacuum_analyze_threshold = 1);
