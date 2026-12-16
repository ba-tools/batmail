-- Trash retention: off until the owner chooses how long Trash keeps mail.
-- One row at most. The worker reads it and purges Trash older than that,
-- one mailbox copy at a time; shared content goes only with its last copy.
CREATE TABLE public.mail_retention_policies (
  "id" SMALLINT NOT NULL DEFAULT 1,
  "trash_retention_days" INTEGER,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "mail_retention_policies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mail_retention_policies_single_row_check" CHECK ("id" = 1),
  CONSTRAINT "mail_retention_policies_trash_days_check"
    CHECK ("trash_retention_days" IS NULL OR "trash_retention_days" IN (30, 60, 90, 180, 365))
);

-- Finding Trash that has outlived the policy.
CREATE INDEX "idx_mailbox_items_trash_age"
  ON public.mailbox_items ("trashed_at")
  WHERE "folder" = 'TRASH' AND "purged_at" IS NULL;

GRANT SELECT, INSERT, UPDATE ON TABLE public.mail_retention_policies TO batmail_web;
GRANT SELECT ON TABLE public.mail_retention_policies TO batmail_worker;

-- Purging a sent message's last copy also erases the draft it was sent
-- from (its words, recipients and file names). The worker now does that
-- for Trash the policy purges, so it may clear exactly those columns.
GRANT SELECT, DELETE ON TABLE public.draft_recipients TO batmail_worker;
GRANT UPDATE ("subject", "text_body", "html_body", "revision", "updated_at") ON TABLE public.drafts TO batmail_worker;
