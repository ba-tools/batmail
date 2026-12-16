-- Saved DNS tokens: only the web app reaches them, and each points at a vault
-- item of its own kind.
DO $$
DECLARE
  token_vault_id UUID;
  other_vault_id UUID;
BEGIN
  IF has_table_privilege('batmail_worker', 'public.dns_tokens', 'SELECT,INSERT,UPDATE,DELETE')
    OR NOT has_table_privilege('batmail_web', 'public.dns_tokens', 'SELECT')
    OR NOT has_table_privilege('batmail_web', 'public.dns_tokens', 'DELETE')
  THEN
    RAISE EXCEPTION 'dns_tokens grants are wrong: the web app only';
  END IF;

  INSERT INTO public.vault_items
    (purpose, ciphertext, nonce, auth_tag, wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version)
  VALUES ('DNS_HOST_CREDENTIAL', '\x01', decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'),
    decode(repeat('00', 32), 'hex'), decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), 1)
  RETURNING id INTO token_vault_id;
  INSERT INTO public.vault_items
    (purpose, ciphertext, nonce, auth_tag, wrapped_data_key, wrapped_data_key_nonce, wrapped_data_key_auth_tag, key_version)
  VALUES ('DOMAIN_RESEND_API_KEY', '\x01', decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'),
    decode(repeat('00', 32), 'hex'), decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), 1)
  RETURNING id INTO other_vault_id;

  INSERT INTO public.dns_tokens (name, vault_item_id, key_hint) VALUES ('Cloudflare DNS', token_vault_id, '…w4Qp');

  BEGIN
    INSERT INTO public.dns_tokens (name, vault_item_id, key_hint) VALUES ('Other', other_vault_id, '…x9Zk');
    RAISE EXCEPTION 'A DNS token was linked to a secret of another kind';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'DNS token vault purpose mismatch%' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM public.vault_items WHERE id = token_vault_id;
    RAISE EXCEPTION 'The secret of a saved DNS token was deleted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END
$$;

SELECT 'dns_tokens_validation=passed' AS validation_result;
