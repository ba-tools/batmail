DO $$
DECLARE
  selected_domain UUID;
  selected_account UUID;
  draft_id UUID;
  first_save_count INTEGER;
  stale_save_count INTEGER;
BEGIN
  INSERT INTO public.domains (name)
  VALUES ('drafts.example.com')
  RETURNING id INTO selected_domain;

  INSERT INTO public.accounts (email_address, domain_id)
  VALUES ('writer@drafts.example.com', selected_domain)
  RETURNING id INTO selected_account;

  INSERT INTO public.drafts (
    account_id,
    subject,
    text_body
  )
  VALUES (
    selected_account,
    'Recovery validation',
    'revision one'
  )
  RETURNING id INTO draft_id;

  UPDATE public.drafts
  SET
    subject = 'Acknowledged revision',
    revision = revision + 1,
    last_acknowledged_at = CURRENT_TIMESTAMP
  WHERE id = draft_id
    AND revision = 1;
  GET DIAGNOSTICS first_save_count = ROW_COUNT;

  UPDATE public.drafts
  SET
    subject = 'Stale overwrite',
    revision = revision + 1
  WHERE id = draft_id
    AND revision = 1;
  GET DIAGNOSTICS stale_save_count = ROW_COUNT;

  IF first_save_count <> 1 OR stale_save_count <> 0 THEN
    RAISE EXCEPTION 'Draft compare-and-swap recovery failed';
  END IF;
END
$$;

SELECT 'draft_recovery_validation=passed' AS validation_result;
