-- Recording a notice-queue read marks the provider setup's webhook healthy;
-- the row's updated_at moves with it, as on every other change to the row.
-- The worker's own login could write the two webhook columns but not that one.
GRANT UPDATE (updated_at) ON TABLE public.domain_provider_setups TO batmail_worker;
