-- The worker asks a provider whether a domain's DNS records are verified yet,
-- and records the answer: the status columns of the setup, its records and
-- the domain, and nothing else of them.
GRANT UPDATE (verification_status), UPDATE (verification_checked_at) ON TABLE public.domain_provider_setups TO batmail_worker;
GRANT UPDATE (status), UPDATE (checked_at) ON TABLE public.domain_dns_records TO batmail_worker;
GRANT UPDATE (verified), UPDATE (verification_status), UPDATE (verification_checked_at), UPDATE (updated_at) ON TABLE public.domains TO batmail_worker;

-- Only while the provider is still looking for the records.
CREATE POLICY batmail_worker_record_verification ON public.domain_provider_setups FOR UPDATE TO batmail_worker
  USING (verification_status = ANY (ARRAY['PENDING'::public."DomainVerificationStatus", 'PARTIALLY_VERIFIED'::public."DomainVerificationStatus"]))
  WITH CHECK (true);
