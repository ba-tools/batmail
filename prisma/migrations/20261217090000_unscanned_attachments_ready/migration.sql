-- A file is ready to send once it is scanned clean, or, when no virus
-- scanner is set up, once its other checks pass (recorded as not scanned).
-- Before this, a file could never become ready without a scanner.
ALTER TABLE public.draft_attachments DROP CONSTRAINT draft_attachments_ready_is_clean_check;
ALTER TABLE public.draft_attachments ADD CONSTRAINT draft_attachments_ready_is_clean_check CHECK (((state <> ALL (ARRAY['READY'::public."DraftAttachmentState", 'SENT'::public."DraftAttachmentState"])) OR (scan_status = ANY (ARRAY['CLEAN'::public."AttachmentScanStatus", 'UNSCANNED'::public."AttachmentScanStatus"]))));
