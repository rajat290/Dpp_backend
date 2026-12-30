-- Workspace-scoped integration connection registry and sync execution ledger.
-- OAuth tokens and provider secrets are deliberately not stored by this migration.
BEGIN;

CREATE TABLE integration_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('sap','oracle','dynamics','salesforce')),
  category text NOT NULL CHECK (category IN ('ERP','CRM')),
  display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 2 AND 120),
  instance_url text,
  environment text NOT NULL DEFAULT 'production' CHECK (environment IN ('production','sandbox','development')),
  selected_domains jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(selected_domains)='array'),
  status text NOT NULL DEFAULT 'authorization_pending' CHECK (status IN ('draft','authorization_pending','connected','error','disabled')),
  authorization_method text NOT NULL DEFAULT 'not_configured',
  external_account_id text,
  last_health_check_at timestamptz,
  last_error_code text,
  last_error_message text,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  UNIQUE (id, workspace_id)
);
CREATE INDEX integration_connections_workspace_status_idx
  ON integration_connections(workspace_id,status,created_at DESC);

CREATE TABLE integration_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  connection_id uuid NOT NULL,
  sync_type text NOT NULL CHECK (sync_type IN ('initial','incremental','manual')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  requested_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  records_read integer NOT NULL DEFAULT 0 CHECK (records_read >= 0),
  records_created integer NOT NULL DEFAULT 0 CHECK (records_created >= 0),
  records_updated integer NOT NULL DEFAULT 0 CHECK (records_updated >= 0),
  records_skipped integer NOT NULL DEFAULT 0 CHECK (records_skipped >= 0),
  error_code text,
  error_summary text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id,workspace_id) REFERENCES integration_connections(id,workspace_id) ON DELETE RESTRICT,
  UNIQUE (id,workspace_id)
);
CREATE INDEX integration_sync_runs_workspace_created_idx
  ON integration_sync_runs(workspace_id,connection_id,created_at DESC);

ALTER TABLE integration_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_connections_tenant_isolation ON integration_connections
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

ALTER TABLE integration_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_sync_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_sync_runs_tenant_isolation ON integration_sync_runs
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

GRANT SELECT,INSERT,UPDATE ON integration_connections TO dpp_app;
GRANT SELECT,INSERT,UPDATE ON integration_sync_runs TO dpp_app;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO dpp_app;

COMMIT;
