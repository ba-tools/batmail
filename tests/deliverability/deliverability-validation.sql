-- Deliverability. A suppressed address is listed once, in lower case,
-- with a known reason and a code-only detail; an event's
-- recipient outcomes are a short array; a domain's check keeps known states
-- and goes with its domain. The worker adds suppressions (never takes them
-- off), keeps checks and reads the provider's DNS records; no other role
-- has anything. Runs in the validation transaction, which is
-- rolled back.

DO $$
DECLARE
  d UUID := gen_random_uuid();
  refused BOOLEAN;
BEGIN
  INSERT INTO public.domains (id, name) VALUES (d, 'deliverability.example.com');

  -- Suppression: lower case, listed once, known reasons, codes only.
  INSERT INTO public.suppressed_addresses (address, reason, detail_code, provider)
  VALUES ('gone@example.net', 'BOUNCE', 'NoEmail', 'ses');
  refused := false;
  BEGIN
    INSERT INTO public.suppressed_addresses (address, reason) VALUES ('gone@example.net', 'COMPLAINT');
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an address was listed twice'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.suppressed_addresses (address, reason) VALUES ('Gone@Example.net', 'BOUNCE');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a suppressed address wasn''t lower case'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.suppressed_addresses (address, reason) VALUES ('Anna <anna@example.net>', 'BOUNCE');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a suppressed address held a name'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.suppressed_addresses (address, reason) VALUES ('x@example.net', 'ANNOYED');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an unknown suppression reason was kept'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.suppressed_addresses (address, reason, detail_code)
    VALUES ('y@example.net', 'BOUNCE', '550 5.1.1 user unknown');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a suppression kept the provider''s free text'; END IF;

  -- A domain's check: known states, an array of findings, gone with the domain.
  INSERT INTO public.domain_auth_checks (domain_id, spf, dkim, dmarc, findings, checked_at)
  VALUES (d, 'GOOD', 'PROBLEM', 'ATTENTION', '[{"check":"DKIM","code":"DKIM_MISSING"}]', CURRENT_TIMESTAMP);
  refused := false;
  BEGIN
    UPDATE public.domain_auth_checks SET spf = 'FINE' WHERE domain_id = d;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an unknown check state was kept'; END IF;
  refused := false;
  BEGIN
    UPDATE public.domain_auth_checks SET findings = '{"code":"x"}' WHERE domain_id = d;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'findings weren''t a list'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.domain_auth_checks (domain_id, spf, dkim, dmarc, checked_at)
    VALUES (d, 'GOOD', 'GOOD', 'GOOD', CURRENT_TIMESTAMP);
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a domain had two checks'; END IF;
  DELETE FROM public.domains WHERE id = d;
  IF EXISTS (SELECT 1 FROM public.domain_auth_checks WHERE domain_id = d) THEN
    RAISE EXCEPTION 'a check outlived its domain';
  END IF;

  -- Recipient outcomes are a list, and a short one.
  IF (SELECT column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'provider_mail_events' AND column_name = 'recipient_outcomes')
     NOT LIKE '''[]''::jsonb%' THEN
    RAISE EXCEPTION 'recipient outcomes don''t default to an empty list';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'provider_mail_events_recipient_outcomes_check'
  ) THEN
    RAISE EXCEPTION 'recipient outcomes aren''t checked';
  END IF;

  -- Roles.
  IF NOT has_table_privilege('batmail_web', 'public.suppressed_addresses', 'SELECT,INSERT,DELETE') THEN
    RAISE EXCEPTION 'the web can''t keep the suppression list';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.suppressed_addresses', 'SELECT')
     OR NOT has_table_privilege('batmail_worker', 'public.suppressed_addresses', 'INSERT')
     OR has_table_privilege('batmail_worker', 'public.suppressed_addresses', 'DELETE')
     OR has_table_privilege('batmail_worker', 'public.suppressed_addresses', 'UPDATE') THEN
    RAISE EXCEPTION 'the worker''s access to the suppression list is wrong';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.domain_auth_checks', 'SELECT,INSERT,UPDATE')
     OR has_table_privilege('batmail_worker', 'public.domain_auth_checks', 'DELETE') THEN
    RAISE EXCEPTION 'the worker''s access to domain checks is wrong';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.domain_dns_records', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.domain_dns_records', 'INSERT')
     OR has_table_privilege('batmail_worker', 'public.domain_dns_records', 'UPDATE') THEN
    RAISE EXCEPTION 'the worker''s access to DNS records is wrong';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name IN ('suppressed_addresses', 'domain_auth_checks')
      AND grantee NOT IN ('batmail_web', 'batmail_worker')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.suppressed_addresses'::regclass)
  ) THEN
    RAISE EXCEPTION 'a role other than the runtime logins can read deliverability';
  END IF;
END
$$;

SELECT 'deliverability_validation=passed' AS validation_result;
