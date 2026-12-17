-- Composer attachments: grants, size and scan rules, and the draft link.
-- Runs after all migrations, in the validation transaction.

DO $$
DECLARE
  test_domain_id UUID := '01984d40-67d0-7bd1-bb56-34c1442c0002';
  test_account_id UUID := '01984d40-67d0-7bd1-bb56-34c1442c0003';
  test_draft_id UUID := '01984d40-67d0-7bd1-bb56-34c1442c0004';
  good_sha TEXT := repeat('a', 64);
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = 'draft_attachments'
      AND grantee NOT IN ('batmail_web', 'batmail_worker')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.draft_attachments'::regclass)
  ) THEN
    RAISE EXCEPTION 'A role other than the runtime logins can reach draft_attachments';
  END IF;
  IF NOT has_table_privilege('batmail_web', 'public.draft_attachments', 'INSERT')
    OR has_table_privilege('batmail_web', 'public.draft_attachments', 'DELETE')
    OR has_table_privilege('batmail_worker', 'public.draft_attachments', 'INSERT')
    OR has_table_privilege('batmail_worker', 'public.draft_attachments', 'DELETE')
    OR NOT has_table_privilege('batmail_worker', 'public.draft_attachments', 'UPDATE')
  THEN
    RAISE EXCEPTION 'draft_attachments grants are wrong: app inserts, nobody deletes, worker only reads and updates';
  END IF;

  -- the worker reads drafts to finish a claimed send, and nothing more.
  IF NOT has_table_privilege('batmail_worker', 'public.drafts', 'SELECT')
    OR has_table_privilege('batmail_worker', 'public.drafts', 'UPDATE')
    OR has_table_privilege('batmail_worker', 'public.drafts', 'INSERT')
    OR has_table_privilege('batmail_worker', 'public.drafts', 'DELETE')
  THEN
    RAISE EXCEPTION 'The worker must only read drafts';
  END IF;

  INSERT INTO public.domains (id, name)
  VALUES (test_domain_id, 'files.example.com');
  INSERT INTO public.accounts (id, email_address, domain_id)
  VALUES (test_account_id, 'hello@files.example.com', test_domain_id);
  INSERT INTO public.drafts (id, account_id)
  VALUES (test_draft_id, test_account_id);

  INSERT INTO public.draft_attachments
    (draft_id, filename, declared_content_type, size_bytes, sha256, bucket, object_key)
  VALUES (test_draft_id, 'notes.pdf', 'application/pdf', 25000000, good_sha, 'attachments', 'quarantine/validation/1');

  BEGIN
    INSERT INTO public.draft_attachments
      (draft_id, filename, declared_content_type, size_bytes, sha256, bucket, object_key)
    VALUES (test_draft_id, 'big.bin', 'application/octet-stream', 25000001, good_sha, 'attachments', 'quarantine/validation/2');
    RAISE EXCEPTION 'A file over 25 MB was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.draft_attachments
      (draft_id, filename, declared_content_type, size_bytes, sha256, bucket, object_key)
    VALUES (test_draft_id, 'notes.txt', 'text/plain', 10, repeat('A', 64), 'attachments', 'quarantine/validation/4');
    RAISE EXCEPTION 'A file with a malformed checksum was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO public.draft_attachments
      (draft_id, filename, declared_content_type, size_bytes, sha256, bucket, object_key)
    VALUES (test_draft_id, 'copy.pdf', 'application/pdf', 10, good_sha, 'attachments', 'quarantine/validation/1');
    RAISE EXCEPTION 'Two files shared one storage object key';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.draft_attachments SET state = 'READY' WHERE object_key = 'quarantine/validation/1';
    RAISE EXCEPTION 'A file became ready without a clean scan';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    UPDATE public.draft_attachments SET state = 'READY', scan_status = 'INFECTED'
      WHERE object_key = 'quarantine/validation/1';
    RAISE EXCEPTION 'An infected file became ready';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- With no scanner set up, a checked file is ready, recorded as not scanned.
  UPDATE public.draft_attachments SET state = 'READY', scan_status = 'UNSCANNED'
    WHERE object_key = 'quarantine/validation/1';
  UPDATE public.draft_attachments SET state = 'CHECKING', scan_status = 'PENDING'
    WHERE object_key = 'quarantine/validation/1';

  BEGIN
    INSERT INTO public.draft_attachments
      (draft_id, filename, declared_content_type, size_bytes, sha256, bucket, object_key)
    VALUES ('01984d40-67d0-7bd1-bb56-34c1442c0099', 'x', 'text/plain', 1, good_sha, 'attachments', 'quarantine/validation/3');
    RAISE EXCEPTION 'A file was attached to a draft that does not exist';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END
$$;

SELECT 'draft_attachments_validation=passed' AS validation_result;
