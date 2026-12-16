-- Enough of a saved key to recognise it by (its first and last characters),
-- so a list of keys needs no decryption. Keys saved before this get theirs
-- once, from the app, the first time they are listed.
ALTER TABLE public.provider_connection_credentials ADD COLUMN key_hint character varying(64);

-- As before, plus: a missing hint can be filled in once, and never changes.
CREATE OR REPLACE FUNCTION private.enforce_provider_credential_lifecycle() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Provider credential history is retained';
  END IF;

  IF OLD.connection_id IS DISTINCT FROM NEW.connection_id
    OR OLD.verified_at IS DISTINCT FROM NEW.verified_at
    OR OLD.activated_at IS DISTINCT FROM NEW.activated_at
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR (OLD.key_hint IS NOT NULL AND OLD.key_hint IS DISTINCT FROM NEW.key_hint)
  THEN
    RAISE EXCEPTION 'Provider credential identity is immutable';
  END IF;

  IF OLD.key_hint IS NULL AND NEW.key_hint IS NOT NULL
    AND OLD.status = NEW.status
    AND OLD.vault_item_id IS NOT DISTINCT FROM NEW.vault_item_id
    AND OLD.retiring_at IS NOT DISTINCT FROM NEW.retiring_at
    AND OLD.retired_at IS NOT DISTINCT FROM NEW.retired_at
  THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'ACTIVE' AND NEW.status = 'RETIRING'
    AND OLD.vault_item_id = NEW.vault_item_id
    AND OLD.retiring_at IS NULL
    AND NEW.retiring_at IS NOT NULL
    AND NEW.retired_at IS NULL
  THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'RETIRING' AND NEW.status = 'RETIRED'
    AND OLD.vault_item_id IS NOT NULL
    AND NEW.vault_item_id IS NULL
    AND NEW.retiring_at = OLD.retiring_at
    AND OLD.retired_at IS NULL
    AND NEW.retired_at IS NOT NULL
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid provider credential transition';
END
$$;
