-- The database holds a domain's life to its rules.
-- - A name, and an address's name, is held only while in use: an archive
--   and a newer domain of the same name live side by side.
-- - Each state carries its time; a deleted domain never comes back.
-- - An archived setup doesn't stop a newer one adopting the provider's domain.
-- Runs in the validation transaction, which is rolled back.

DO $$
DECLARE
  conn UUID := gen_random_uuid();
  archive UUID := gen_random_uuid();
  newer UUID := gen_random_uuid();
  deleted UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.provider_connections (id, provider, name)
  VALUES (conn, 'resend', 'validation');

  INSERT INTO public.domains (id, name, lifecycle, archived_at)
  VALUES (archive, 'lifecycle.example.com', 'ARCHIVED', CURRENT_TIMESTAMP);
  INSERT INTO public.domains (id, name) VALUES (newer, 'lifecycle.example.com');
  INSERT INTO public.accounts (domain_id, email_address, is_active, archived_at)
  VALUES (archive, 'hello@lifecycle.example.com', false, CURRENT_TIMESTAMP);
  INSERT INTO public.accounts (domain_id, email_address)
  VALUES (newer, 'hello@lifecycle.example.com');
  INSERT INTO public.domain_provider_setups (domain_id, connection_id, provider, provider_domain_id, archived_at)
  VALUES (archive, conn, 'resend', 'rd-shared', CURRENT_TIMESTAMP);
  INSERT INTO public.domain_provider_setups (domain_id, connection_id, provider, provider_domain_id)
  VALUES (newer, conn, 'resend', 'rd-shared');

  -- Two domains of a name in use: refused.
  BEGIN
    INSERT INTO public.domains (name, lifecycle, restore_started_at)
    VALUES ('lifecycle.example.com', 'RESTORING', CURRENT_TIMESTAMP);
    RAISE EXCEPTION 'a second domain of a name in use was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  -- Two addresses of a name in use: refused.
  BEGIN
    INSERT INTO public.accounts (domain_id, email_address)
    VALUES (newer, 'hello@lifecycle.example.com');
    RAISE EXCEPTION 'a second address of a name in use was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  -- Two setups in use of one provider domain: refused.
  BEGIN
    INSERT INTO public.domain_provider_setups (domain_id, connection_id, provider, provider_domain_id)
    VALUES (newer, conn, 'resend', 'rd-shared');
    RAISE EXCEPTION 'a second setup of a provider domain was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  -- Each state carries its time.
  BEGIN
    UPDATE public.domains SET lifecycle = 'ARCHIVED', archived_at = NULL WHERE id = archive;
    RAISE EXCEPTION 'an archive without its time was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.domains SET lifecycle = 'RESTORING' WHERE id = archive;
    RAISE EXCEPTION 'a restore without its start was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  -- Deleted is final.
  INSERT INTO public.domains (id, name, lifecycle, deleted_at)
  VALUES (deleted, 'deleted.example.com', 'DELETED', CURRENT_TIMESTAMP);
  BEGIN
    UPDATE public.domains SET lifecycle = 'ARCHIVED', archived_at = CURRENT_TIMESTAMP WHERE id = deleted;
    RAISE EXCEPTION 'a deleted domain came back';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE 'a deleted domain cannot change state%' THEN RAISE; END IF;
  END;
END
$$;

SELECT 'domain_lifecycle_validation=passed' AS validation_result;
