-- A domain's DNS records are looked up by Batmail itself, less and less
-- often, for three days after the owner says they are added. The provider is
-- asked to verify once they are all there.
ALTER TABLE public.domains
  ADD COLUMN dns_check_started_at TIMESTAMPTZ,
  ADD COLUMN dns_checked_at TIMESTAMPTZ,
  ADD COLUMN dns_check_next_at TIMESTAMPTZ,
  ADD CONSTRAINT domains_dns_check_check CHECK (dns_check_next_at IS NULL OR dns_check_started_at IS NOT NULL);
ALTER TABLE public.domain_provider_setups
  ADD COLUMN verification_requested_at TIMESTAMPTZ;
-- What the last lookup found: the record, nothing, or another value.
ALTER TABLE public.domain_dns_records
  ADD COLUMN lookup_status VARCHAR(16),
  ADD COLUMN lookup_value TEXT,
  ADD CONSTRAINT domain_dns_records_lookup_check CHECK (
    (lookup_status IS NULL OR lookup_status IN ('FOUND', 'MISSING', 'WRONG'))
    AND (lookup_value IS NULL OR lookup_status = 'WRONG')
  );

-- Domains a provider is already checking go on, from now.
UPDATE public.domains d SET dns_check_started_at = now(), dns_check_next_at = now()
WHERE d.lifecycle = 'ACTIVE' AND NOT d.verified AND EXISTS (
  SELECT 1 FROM public.domain_provider_setups s
  WHERE s.domain_id = d.id AND s.archived_at IS NULL AND s.verification_status IN ('PENDING', 'PARTIALLY_VERIFIED')
);

GRANT UPDATE (dns_checked_at), UPDATE (dns_check_next_at) ON TABLE public.domains TO batmail_worker;
GRANT UPDATE (verification_requested_at) ON TABLE public.domain_provider_setups TO batmail_worker;
GRANT UPDATE (lookup_status), UPDATE (lookup_value) ON TABLE public.domain_dns_records TO batmail_worker;

-- The worker records a check only for a domain whose owner started one, and
-- never changes a verified setup.
DROP POLICY batmail_worker_record_verification ON public.domain_provider_setups;
CREATE POLICY batmail_worker_record_verification ON public.domain_provider_setups FOR UPDATE TO batmail_worker
  USING (
    verification_status <> 'VERIFIED'::public."DomainVerificationStatus"
    AND EXISTS (SELECT 1 FROM public.domains d WHERE d.id = domain_id AND d.dns_check_started_at IS NOT NULL)
  )
  WITH CHECK (true);
