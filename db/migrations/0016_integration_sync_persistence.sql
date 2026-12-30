-- Persistent integration sync outcomes, canonical records and retry history.
BEGIN;

ALTER TABLE integration_sync_runs
  ADD COLUMN scenario text NOT NULL DEFAULT 'live' CHECK (scenario IN ('live','success','partial','invalid','failure')),
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN duplicates integer NOT NULL DEFAULT 0 CHECK (duplicates >= 0),
  ADD COLUMN invalid_records integer NOT NULL DEFAULT 0 CHECK (invalid_records >= 0),
  ADD COLUMN needs_review integer NOT NULL DEFAULT 0 CHECK (needs_review >= 0);

CREATE TABLE integration_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  connection_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('sap','oracle','dynamics','salesforce')),
  record_type text NOT NULL CHECK (record_type IN ('material','supplier','purchase_order','production_batch','buyer_account','contact','opportunity')),
  source_record_type text NOT NULL,
  source_id text NOT NULL CHECK (length(trim(source_id)) BETWEEN 1 AND 240),
  display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 500),
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes)='object'),
  idempotency_key text NOT NULL,
  first_seen_run_id uuid NOT NULL,
  last_seen_run_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id,workspace_id) REFERENCES integration_connections(id,workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (first_seen_run_id,workspace_id) REFERENCES integration_sync_runs(id,workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (last_seen_run_id,workspace_id) REFERENCES integration_sync_runs(id,workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id,connection_id,record_type,source_id),
  UNIQUE (workspace_id,idempotency_key)
);
CREATE INDEX integration_records_workspace_type_idx ON integration_records(workspace_id,record_type,updated_at DESC);

CREATE TABLE integration_sync_record_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  run_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('sap','oracle','dynamics','salesforce')),
  source_record_type text NOT NULL,
  source_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('created','updated','duplicate','invalid','needs_review','failed')),
  display_name text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload)='object'),
  message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id,workspace_id) REFERENCES integration_sync_runs(id,workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (connection_id,workspace_id) REFERENCES integration_connections(id,workspace_id) ON DELETE RESTRICT
);
CREATE INDEX integration_sync_record_events_run_idx ON integration_sync_record_events(workspace_id,run_id,created_at);

CREATE TABLE integration_sync_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  run_id uuid NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number BETWEEN 1 AND 10),
  status text NOT NULL CHECK (status IN ('succeeded','retryable_error','failed')),
  error_code text,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id,workspace_id) REFERENCES integration_sync_runs(id,workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id,run_id,attempt_number)
);

ALTER TABLE integration_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_records FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_records_tenant_isolation ON integration_records
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

ALTER TABLE integration_sync_record_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_sync_record_events FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_sync_record_events_tenant_isolation ON integration_sync_record_events
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

ALTER TABLE integration_sync_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_sync_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_sync_attempts_tenant_isolation ON integration_sync_attempts
  USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);

GRANT SELECT,INSERT,UPDATE ON integration_records TO dpp_app;
GRANT SELECT,INSERT,UPDATE ON integration_sync_record_events TO dpp_app;
GRANT SELECT,INSERT,UPDATE ON integration_sync_attempts TO dpp_app;

COMMIT;
