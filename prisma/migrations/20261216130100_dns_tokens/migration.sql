-- Cloudflare tokens that may only change DNS, kept so the next domain needs
-- no new one. The token itself is in the vault.
CREATE TABLE "dns_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(80) NOT NULL,
    "vault_item_id" UUID NOT NULL,
    "key_hint" VARCHAR(64) NOT NULL,
    "checked_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dns_tokens_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "dns_tokens_name_check" CHECK (length(btrim("name")) > 0)
);

CREATE UNIQUE INDEX "uq_dns_tokens_name" ON "dns_tokens"("name");
CREATE UNIQUE INDEX "uq_dns_tokens_vault_item_id" ON "dns_tokens"("vault_item_id");

ALTER TABLE "dns_tokens" ADD CONSTRAINT "dns_tokens_vault_item_fkey"
  FOREIGN KEY ("vault_item_id") REFERENCES "vault_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE FUNCTION private.require_dns_token_vault_purpose() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.vault_items
    WHERE id = NEW.vault_item_id
      AND purpose = 'DNS_HOST_CREDENTIAL'
  ) THEN
    RAISE EXCEPTION 'DNS token vault purpose mismatch';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.require_dns_token_vault_purpose() FROM PUBLIC;

CREATE TRIGGER dns_tokens_vault_purpose BEFORE INSERT OR UPDATE OF vault_item_id
  ON public.dns_tokens FOR EACH ROW EXECUTE FUNCTION private.require_dns_token_vault_purpose();

-- Only the web app changes DNS: the worker can read neither the row nor the
-- secret (its vault policy lists the purposes it may see).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.dns_tokens TO batmail_web;
