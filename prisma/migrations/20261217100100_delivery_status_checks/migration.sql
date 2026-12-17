-- When the worker last asked the provider how a sent email went, so each
-- send is asked again at its own pace until its status is final.
ALTER TABLE public.delivery_attempts ADD COLUMN status_checked_at TIMESTAMPTZ;
