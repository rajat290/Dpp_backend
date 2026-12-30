-- OAuth authorization state and encrypted provider credential vault.
BEGIN;

CREATE TABLE integration_oauth_states (
  state_hash text PRIMARY KEY CHECK (length(state_hash)=64),
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  initiated_by uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  code_verifier_ciphertext text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id,workspace_id) REFERENCES integration_connections(id,workspace_id) ON DELETE CASCADE
);
CREATE INDEX integration_oauth_states_expiry_idx ON integration_oauth_states(expires_at);

CREATE TABLE integration_credentials (
  connection_id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  token_payload_ciphertext text NOT NULL,
  token_expires_at timestamptz,
  granted_scopes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id,workspace_id) REFERENCES integration_connections(id,workspace_id) ON DELETE CASCADE
);

ALTER TABLE integration_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_oauth_states_tenant_isolation ON integration_oauth_states
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

ALTER TABLE integration_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_credentials_tenant_isolation ON integration_credentials
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

GRANT SELECT,INSERT,UPDATE,DELETE ON integration_oauth_states TO dpp_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON integration_credentials TO dpp_app;

COMMIT;
