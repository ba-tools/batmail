-- The guided setup's progress: one row, only known statuses, steps and
-- providers, never "none" both ways, the domain and address it names cleared
-- when they go, and who may reach the table. Runs after all migrations, in
-- the validation transaction, which is rolled back.

DO $$
DECLARE
  refused BOOLEAN;
  bad TEXT;
  new_domain UUID;
  new_address UUID;
BEGIN
  INSERT INTO public.onboarding_progress (id) VALUES (1);

  IF NOT EXISTS (
    SELECT 1 FROM public.onboarding_progress
    WHERE id = 1 AND status = 'open' AND current_step = 'domain' AND completed_steps = ARRAY[]::TEXT[]
      AND receiving_provider IS NULL AND sending_provider IS NULL
  ) THEN
    RAISE EXCEPTION 'a new progress row does not start open on the first step';
  END IF;

  -- One row per install.
  refused := false;
  BEGIN
    INSERT INTO public.onboarding_progress (id) VALUES (2);
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a second progress row was accepted'; END IF;

  -- Known statuses and steps only.
  FOREACH bad IN ARRAY ARRAY['finished', '', 'OPEN'] LOOP
    refused := false;
    BEGIN
      UPDATE public.onboarding_progress SET status = bad WHERE id = 1;
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'an unknown status was accepted: "%"', bad; END IF;
  END LOOP;

  FOREACH bad IN ARRAY ARRAY['billing', '', 'welcome', 'test', 'personalize', 'Domain'] LOOP
    refused := false;
    BEGIN
      UPDATE public.onboarding_progress SET current_step = bad WHERE id = 1;
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'an unknown step was accepted: "%"', bad; END IF;

    refused := false;
    BEGIN
      UPDATE public.onboarding_progress SET completed_steps = ARRAY['domain', bad] WHERE id = 1;
    EXCEPTION WHEN check_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'an unknown done step was accepted: "%"', bad; END IF;
  END LOOP;

  refused := false;
  BEGIN
    UPDATE public.onboarding_progress SET completed_steps = ARRAY['domain', NULL] WHERE id = 1;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a null done step was accepted'; END IF;

  -- Known providers only, and never "none" both ways.
  refused := false;
  BEGIN
    UPDATE public.onboarding_progress SET receiving_provider = 'gmail' WHERE id = 1;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an unknown receiving provider was accepted'; END IF;

  refused := false;
  BEGIN
    UPDATE public.onboarding_progress SET sending_provider = 'gmail' WHERE id = 1;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an unknown sending provider was accepted'; END IF;

  refused := false;
  BEGIN
    UPDATE public.onboarding_progress SET receiving_provider = 'none', sending_provider = 'none' WHERE id = 1;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'choosing nothing both ways was accepted'; END IF;

  UPDATE public.onboarding_progress
  SET status = 'later', current_step = 'address', completed_steps = ARRAY['domain', 'providers'],
      receiving_provider = 'ses', sending_provider = 'none'
  WHERE id = 1;

  -- The domain and address it names exist; removing them clears the link.
  INSERT INTO public.domains (name) VALUES ('onboarding.example.com') RETURNING id INTO new_domain;
  INSERT INTO public.accounts (email_address, domain_id) VALUES ('hello@onboarding.example.com', new_domain)
  RETURNING id INTO new_address;
  UPDATE public.onboarding_progress SET domain_id = new_domain, address_id = new_address WHERE id = 1;

  refused := false;
  BEGIN
    UPDATE public.onboarding_progress SET domain_id = gen_random_uuid() WHERE id = 1;
  EXCEPTION WHEN foreign_key_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a progress row named a domain that does not exist'; END IF;

  DELETE FROM public.accounts WHERE id = new_address;
  DELETE FROM public.domains WHERE id = new_domain;
  IF EXISTS (SELECT 1 FROM public.onboarding_progress WHERE domain_id IS NOT NULL OR address_id IS NOT NULL) THEN
    RAISE EXCEPTION 'removing the domain and address left them named in the progress';
  END IF;

  -- Grants: the web reads, makes and changes the row and never deletes it;
  -- the worker has nothing.
  IF NOT has_table_privilege('batmail_web', 'public.onboarding_progress', 'SELECT')
     OR NOT has_table_privilege('batmail_web', 'public.onboarding_progress', 'INSERT')
     OR NOT has_table_privilege('batmail_web', 'public.onboarding_progress', 'UPDATE')
     OR has_table_privilege('batmail_web', 'public.onboarding_progress', 'DELETE')
     OR has_table_privilege('batmail_web', 'public.onboarding_progress', 'TRUNCATE')
     OR has_table_privilege('batmail_web', 'public.onboarding_progress', 'REFERENCES')
     OR has_table_privilege('batmail_web', 'public.onboarding_progress', 'TRIGGER')
  THEN
    RAISE EXCEPTION 'the web login''s onboarding grants are not SELECT, INSERT, UPDATE';
  END IF;
  IF has_table_privilege('batmail_worker', 'public.onboarding_progress', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege('batmail_worker', 'public.onboarding_progress', 'SELECT, INSERT, UPDATE, REFERENCES')
  THEN
    RAISE EXCEPTION 'the worker has a privilege on the onboarding progress';
  END IF;
  IF has_table_privilege('public', 'public.onboarding_progress', 'SELECT') THEN
    RAISE EXCEPTION 'the onboarding progress is granted to PUBLIC';
  END IF;
END
$$;

-- The web login, acting: it changes the row and cannot delete it.
SET LOCAL ROLE batmail_web;

DO $$
DECLARE
  changed INTEGER;
BEGIN
  UPDATE public.onboarding_progress SET status = 'open', current_step = 'domain' WHERE id = 1;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN RAISE EXCEPTION 'the web login could not move the setup on'; END IF;

  BEGIN
    DELETE FROM public.onboarding_progress WHERE id = 1;
    RAISE EXCEPTION 'the web login deleted the progress';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

-- The worker, acting: the progress is closed to it.
SET LOCAL ROLE batmail_worker;

DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.onboarding_progress;
    RAISE EXCEPTION 'the worker read the progress';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.onboarding_progress SET status = 'done' WHERE id = 1;
    RAISE EXCEPTION 'the worker changed the progress';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

SELECT 'onboarding_progress_validation=passed' AS validation_result;
