-- Install-wide privacy choices, one row. No row means the defaults:
-- remote content in received mail stays blocked until loaded.
CREATE TABLE "privacy_settings" (
    "id" BOOLEAN NOT NULL DEFAULT true,
    "remote_content" VARCHAR(8) NOT NULL DEFAULT 'BLOCK',
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "privacy_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "privacy_settings_single_row_check" CHECK ("id"),
    CONSTRAINT "privacy_settings_remote_content_check" CHECK ("remote_content" IN ('BLOCK', 'LOAD'))
);

-- The web app reads and changes it; the worker never needs it.
GRANT SELECT, INSERT, UPDATE ON TABLE public.privacy_settings TO batmail_web;
