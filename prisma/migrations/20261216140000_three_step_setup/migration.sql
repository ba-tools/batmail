-- The guided setup is done once the first mailbox is made. The two steps that
-- came after it go: a setup that had reached one of them is finished.
ALTER TABLE public.onboarding_progress
  DROP CONSTRAINT "onboarding_progress_step_check",
  DROP CONSTRAINT "onboarding_progress_completed_check";

UPDATE public.onboarding_progress
SET status = 'done'
WHERE current_step IN ('test', 'personalize') OR 'address' = ANY (completed_steps);

UPDATE public.onboarding_progress
SET current_step = CASE WHEN current_step IN ('test', 'personalize') THEN 'address' ELSE current_step END,
    completed_steps = array_remove(array_remove(completed_steps, 'test'), 'personalize');

ALTER TABLE public.onboarding_progress
  ADD CONSTRAINT "onboarding_progress_step_check" CHECK (
    "current_step" IN ('domain', 'providers', 'connect', 'dns', 'address')
  ),
  ADD CONSTRAINT "onboarding_progress_completed_check" CHECK (
    "completed_steps" <@ ARRAY['domain', 'providers', 'connect', 'dns', 'address']::TEXT[]
    AND array_position("completed_steps", NULL) IS NULL
  );
