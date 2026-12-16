-- Routing. Aliases, the catch-all and rules stay on their domain; a
-- name is an address or an alias, never both; a rule's action carries only
-- what it uses. The web edits routing, the worker only reads it, and no
-- other role has anything. Runs in the validation transaction, which is
-- rolled back.

DO $$
DECLARE
  d UUID := gen_random_uuid();
  d2 UUID := gen_random_uuid();
  a UUID := gen_random_uuid();
  b UUID := gen_random_uuid();
  elsewhere UUID := gen_random_uuid();
  refused BOOLEAN;
BEGIN
  INSERT INTO public.domains (id, name) VALUES (d, 'routing.example.com'), (d2, 'routing.example.net');
  INSERT INTO public.accounts (id, domain_id, email_address)
  VALUES (a, d, 'hello@routing.example.com'), (b, d, 'sales@routing.example.com'),
         (elsewhere, d2, 'hello@routing.example.net');

  -- Aliases: on their address's domain, lower case, not an address's name.
  INSERT INTO public.address_aliases (domain_id, account_id, email_address)
  VALUES (d, a, 'team@routing.example.com');
  refused := false;
  BEGIN
    INSERT INTO public.address_aliases (domain_id, account_id, email_address)
    VALUES (d, a, 'sales@routing.example.com');
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an alias took an address''s name'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.accounts (domain_id, email_address) VALUES (d, 'team@routing.example.com');
  EXCEPTION WHEN unique_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an address took an alias''s name'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.address_aliases (domain_id, account_id, email_address)
    VALUES (d, elsewhere, 'x@routing.example.com');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an alias pointed at another domain''s address'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.address_aliases (domain_id, account_id, email_address)
    VALUES (d, a, 'Upper@routing.example.com');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an alias kept upper case'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.address_aliases (domain_id, account_id, email_address)
    VALUES (d, a, 'x@routing.example.net');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'an alias was named on another domain'; END IF;

  -- The catch-all is one of the domain's own addresses.
  UPDATE public.domains SET catch_all_account_id = b WHERE id = d;
  refused := false;
  BEGIN
    UPDATE public.domains SET catch_all_account_id = elsewhere WHERE id = d;
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a catch-all pointed at another domain'; END IF;

  -- Rules carry only what their action uses.
  INSERT INTO public.routing_rules (domain_id, position, match_recipient, action, account_id, label, skip_inbox)
  VALUES (d, 0, 'news-*', 'DELIVER', a, 'News', true);
  INSERT INTO public.routing_rules (domain_id, position, action, account_id, forward_to)
  VALUES (d, 1, 'FORWARD', a, 'me@example.net');
  INSERT INTO public.routing_rules (domain_id, position, match_subject, action)
  VALUES (d, 2, 'casino', 'REJECT');
  refused := false;
  BEGIN
    INSERT INTO public.routing_rules (domain_id, position, action, forward_to)
    VALUES (d, 3, 'FORWARD', 'me@example.net');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a forward with no sending address was accepted'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.routing_rules (domain_id, position, action, label)
    VALUES (d, 3, 'REJECT', 'x');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a reject carried a label'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.routing_rules (domain_id, position, action, account_id, forward_to)
    VALUES (d, 3, 'FORWARD', a, 'not an address');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a forward to a non-address was accepted'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.routing_rules (domain_id, position, action, account_id)
    VALUES (d, 3, 'DELIVER', elsewhere);
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a rule delivered to another domain''s address'; END IF;
  refused := false;
  BEGIN
    INSERT INTO public.routing_rules (domain_id, position, match_recipient, action)
    VALUES (d, 3, 'Has Space', 'DELIVER');
  EXCEPTION WHEN check_violation THEN refused := true;
  END;
  IF NOT refused THEN RAISE EXCEPTION 'a malformed recipient pattern was accepted'; END IF;

  -- Who may do what.
  IF NOT has_table_privilege('batmail_web', 'public.routing_rules', 'INSERT')
     OR NOT has_table_privilege('batmail_web', 'public.address_aliases', 'DELETE') THEN
    RAISE EXCEPTION 'the web can''t edit routing';
  END IF;
  IF NOT has_table_privilege('batmail_worker', 'public.routing_rules', 'SELECT')
     OR NOT has_table_privilege('batmail_worker', 'public.address_aliases', 'SELECT')
     OR has_table_privilege('batmail_worker', 'public.routing_rules', 'INSERT')
     OR has_table_privilege('batmail_worker', 'public.address_aliases', 'UPDATE') THEN
    RAISE EXCEPTION 'the worker''s routing access is wrong';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name IN ('routing_rules', 'address_aliases')
      AND grantee NOT IN ('batmail_web', 'batmail_worker')
      AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.routing_rules'::regclass)
  ) THEN
    RAISE EXCEPTION 'a role other than the runtime logins can read routing';
  END IF;
  IF has_function_privilege('batmail_web', 'private.check_routing_names()', 'EXECUTE')
     OR has_function_privilege('batmail_worker', 'private.check_routing_names()', 'EXECUTE') THEN
    RAISE EXCEPTION 'a runtime login can call the routing check';
  END IF;
END
$$;

SELECT 'routing_validation=passed' AS validation_result;
