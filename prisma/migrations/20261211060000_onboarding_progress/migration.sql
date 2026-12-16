-- The guided first run's progress: one row per install, so a stepper left
-- part-way opens where it was, on any device.
CREATE TABLE public.onboarding_progress (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'open',
    "current_step" TEXT NOT NULL DEFAULT 'welcome',
    "completed_steps" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "receiving_provider" TEXT,
    "sending_provider" TEXT,
    "domain_id" UUID,
    "address_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "onboarding_progress_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "onboarding_progress_single_row" CHECK ("id" = 1),
    CONSTRAINT "onboarding_progress_status_check" CHECK ("status" IN ('open', 'later', 'done')),
    CONSTRAINT "onboarding_progress_step_check" CHECK (
      "current_step" IN ('welcome', 'providers', 'connect', 'domain', 'address', 'test', 'personalize')
    ),
    CONSTRAINT "onboarding_progress_completed_check" CHECK (
      "completed_steps" <@ ARRAY['welcome', 'providers', 'connect', 'domain', 'address', 'test', 'personalize']::TEXT[]
      AND array_position("completed_steps", NULL) IS NULL
    ),
    CONSTRAINT "onboarding_progress_receiving_check" CHECK (
      "receiving_provider" IS NULL OR "receiving_provider" IN ('cloudflare', 'resend', 'ses', 'none')
    ),
    CONSTRAINT "onboarding_progress_sending_check" CHECK (
      "sending_provider" IS NULL OR "sending_provider" IN ('cloudflare', 'resend', 'ses', 'none')
    ),
    CONSTRAINT "onboarding_progress_direction_check" CHECK (
      NOT ("receiving_provider" = 'none' AND "sending_provider" = 'none')
    ),
    CONSTRAINT "onboarding_progress_domain_fkey" FOREIGN KEY ("domain_id")
      REFERENCES public.domains ("id") ON DELETE SET NULL ON UPDATE NO ACTION,
    CONSTRAINT "onboarding_progress_address_fkey" FOREIGN KEY ("address_id")
      REFERENCES public.accounts ("id") ON DELETE SET NULL ON UPDATE NO ACTION
);

-- The web app reads and keeps it; nothing deletes it. The worker has no use
-- for it and gets nothing.
GRANT SELECT, INSERT, UPDATE ON TABLE public.onboarding_progress TO batmail_web;
REVOKE ALL ON TABLE public.onboarding_progress FROM batmail_worker;
