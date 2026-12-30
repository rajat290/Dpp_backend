-- Deliberately public-only resolver projection. This table contains no tenant,
-- user, document key, contact, or internal fields; only the approved snapshot.
BEGIN;

CREATE TABLE public_passport_resolver (
  token text PRIMARY KEY CHECK (length(token) BETWEEN 32 AND 128),
  active boolean NOT NULL DEFAULT false,
  public_snapshot jsonb NOT NULL,
  published_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT active OR published_at IS NOT NULL)
);
COMMENT ON TABLE public_passport_resolver IS 'Public allowlisted snapshots for anonymous identifier resolution; never store private fields here.';
GRANT SELECT, INSERT, UPDATE ON public_passport_resolver TO dpp_app;

COMMIT;
