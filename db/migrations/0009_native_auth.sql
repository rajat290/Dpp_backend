-- First-party authentication: password credentials, opaque sessions and one-time action tokens.
-- Raw passwords and raw session/action tokens are never stored.
BEGIN;

CREATE TABLE auth_credentials (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE RESTRICT,
  email_normalized text NOT NULL,
  password_hash text NOT NULL,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX auth_credentials_email_unique ON auth_credentials (lower(email_normalized));

CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  user_agent text,
  ip_hash bytea,
  CHECK (expires_at > created_at)
);
CREATE INDEX auth_sessions_user_active_idx ON auth_sessions(user_id, expires_at DESC)
  WHERE revoked_at IS NULL;
CREATE INDEX auth_sessions_expiry_idx ON auth_sessions(expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE auth_action_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  purpose text NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX auth_action_tokens_user_purpose_idx
  ON auth_action_tokens(user_id, purpose, expires_at DESC)
  WHERE consumed_at IS NULL;

-- These tables are intentionally outside tenant RLS: the auth guard must locate
-- a session before it can establish app.user_id. Only the API runtime role gets
-- access; no client-facing SQL or endpoint may expose token hashes or password hashes.
GRANT SELECT, INSERT, UPDATE ON auth_credentials TO dpp_app;
GRANT SELECT, INSERT, UPDATE ON auth_sessions TO dpp_app;
GRANT SELECT, INSERT, UPDATE ON auth_action_tokens TO dpp_app;

COMMIT;
