-- What keeps failing, for the warnings the app shows: a provider key that
-- stopped working, a domain whose DNS records went missing, and a domain
-- whose mail can't be fetched or sent. One row per signal and subject (a
-- connection or a domain), counting failures in a row; a success resets it.
-- Rows hold codes and times only, never mail.
CREATE TABLE public.health_signals (
    kind              VARCHAR(32)  NOT NULL,
    subject_id        UUID         NOT NULL,
    failures          INTEGER      NOT NULL DEFAULT 0,
    failing_since     TIMESTAMPTZ,
    last_failure_code VARCHAR(64),
    last_ok_at        TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT health_signals_pkey PRIMARY KEY (kind, subject_id),
    CONSTRAINT health_signals_kind_check CHECK (kind IN ('provider_key', 'domain_dns', 'domain_receiving', 'domain_sending')),
    CONSTRAINT health_signals_failing_check CHECK ((failures >= 0) AND ((failures = 0) = (failing_since IS NULL))),
    CONSTRAINT health_signals_code_check CHECK (last_failure_code IS NULL OR last_failure_code ~ '^[A-Za-z0-9_.:-]{1,64}$')
);

-- The web reads them, and clears a key's when the owner replaces it, or a
-- domain's DNS when the owner checks it; the worker records the rest.
GRANT SELECT, INSERT, UPDATE ON TABLE public.health_signals TO batmail_web, batmail_worker;
