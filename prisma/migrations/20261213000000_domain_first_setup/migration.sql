-- The guided setup starts from the domain: the welcome step goes, and the
-- domain's DNS gets a step of its own after its providers are connected.
ALTER TABLE public.onboarding_progress
  DROP CONSTRAINT "onboarding_progress_step_check",
  DROP CONSTRAINT "onboarding_progress_completed_check";

UPDATE public.onboarding_progress
SET current_step = 'domain'
WHERE current_step = 'welcome';

-- A domain marked done under the old order had its DNS shown on that step.
UPDATE public.onboarding_progress
SET completed_steps = array_remove(completed_steps, 'welcome')
  || CASE
       WHEN 'domain' = ANY (completed_steps) AND NOT 'dns' = ANY (completed_steps) THEN ARRAY['dns']
       ELSE ARRAY[]::TEXT[]
     END;

ALTER TABLE public.onboarding_progress
  ALTER COLUMN "current_step" SET DEFAULT 'domain',
  ADD CONSTRAINT "onboarding_progress_step_check" CHECK (
    "current_step" IN ('domain', 'providers', 'connect', 'dns', 'address', 'test', 'personalize')
  ),
  ADD CONSTRAINT "onboarding_progress_completed_check" CHECK (
    "completed_steps" <@ ARRAY['domain', 'providers', 'connect', 'dns', 'address', 'test', 'personalize']::TEXT[]
    AND array_position("completed_steps", NULL) IS NULL
  );
