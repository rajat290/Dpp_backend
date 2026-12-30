-- Durable background execution for integration sync requests.
BEGIN;

ALTER TABLE integration_sync_attempts ALTER COLUMN finished_at DROP NOT NULL;
ALTER TABLE integration_sync_attempts ALTER COLUMN finished_at DROP DEFAULT;

ALTER TABLE integration_sync_runs
  ADD COLUMN progress_percent integer NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  ADD COLUMN processed_records integer NOT NULL DEFAULT 0 CHECK (processed_records >= 0),
  ADD COLUMN progress_message text,
  ADD COLUMN retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0);

CREATE TABLE integration_sync_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  run_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  job_type text NOT NULL CHECK (job_type IN ('test_sync','provider_sync')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','retry_wait','succeeded','failed','cancelled')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_at timestamptz,
  heartbeat_at timestamptz,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  FOREIGN KEY (run_id,workspace_id) REFERENCES integration_sync_runs(id,workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (connection_id,workspace_id) REFERENCES integration_connections(id,workspace_id) ON DELETE RESTRICT,
  UNIQUE (workspace_id,run_id)
);
CREATE INDEX integration_sync_jobs_claim_idx
  ON integration_sync_jobs(status,available_at,created_at)
  WHERE status IN ('queued','retry_wait','running');
CREATE INDEX integration_sync_jobs_workspace_idx
  ON integration_sync_jobs(workspace_id,connection_id,created_at DESC);
CREATE UNIQUE INDEX integration_sync_jobs_one_active_per_connection_idx
  ON integration_sync_jobs(workspace_id,connection_id)
  WHERE status IN ('queued','running','retry_wait');

ALTER TABLE integration_sync_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_sync_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_sync_jobs_tenant_or_worker ON integration_sync_jobs
  USING (
    workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid
    OR current_setting('app.integration_worker',true) = 'true'
  )
  WITH CHECK (
    workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid
    OR current_setting('app.integration_worker',true) = 'true'
  );
GRANT SELECT,INSERT,UPDATE ON integration_sync_jobs TO dpp_app;

-- SKIP LOCKED allows multiple worker processes to claim jobs without double execution.
CREATE OR REPLACE FUNCTION claim_integration_sync_job(worker_id text, lease_seconds integer DEFAULT 120)
RETURNS TABLE (
  id uuid, workspace_id uuid, run_id uuid, connection_id uuid,
  job_type text, attempt_count integer, max_attempts integer, retry_count integer
)
LANGUAGE sql
AS $$
  WITH candidate AS (
    SELECT j.id
    FROM integration_sync_jobs j
    WHERE (
      (j.status IN ('queued','retry_wait') AND j.available_at <= now())
      OR (j.status = 'running' AND j.locked_at < now() - make_interval(secs => GREATEST(lease_seconds,30)))
    )
    ORDER BY j.available_at,j.created_at
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  UPDATE integration_sync_jobs j
  SET status='running',
      attempt_count=j.attempt_count+1,
      locked_by=worker_id,
      locked_at=now(),
      heartbeat_at=now(),
      updated_at=now()
  FROM candidate c
  WHERE j.id=c.id
  RETURNING j.id,j.workspace_id,j.run_id,j.connection_id,j.job_type,j.attempt_count,j.max_attempts,j.retry_count;
$$;
GRANT EXECUTE ON FUNCTION claim_integration_sync_job(text,integer) TO dpp_app;

COMMIT;