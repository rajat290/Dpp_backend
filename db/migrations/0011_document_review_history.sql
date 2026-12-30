-- Durable review history for workspace document records.
BEGIN;

CREATE TABLE document_review_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  document_id uuid NOT NULL,
  decision document_status NOT NULL,
  purpose text,
  notes text,
  reviewed_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (document_id, workspace_id) REFERENCES documents(id, workspace_id) ON DELETE RESTRICT
);

ALTER TABLE document_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_review_events FORCE ROW LEVEL SECURITY;
CREATE POLICY document_review_events_tenant_isolation ON document_review_events
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
GRANT SELECT, INSERT ON document_review_events TO dpp_app;

CREATE INDEX document_review_events_history_idx
  ON document_review_events(workspace_id, document_id, created_at DESC);

CREATE INDEX document_versions_history_idx
  ON document_versions(workspace_id, document_id, version_number DESC);

CREATE INDEX document_links_product_idx
  ON document_links(workspace_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX document_links_material_idx
  ON document_links(workspace_id, material_id) WHERE material_id IS NOT NULL;
CREATE INDEX document_links_supplier_idx
  ON document_links(workspace_id, supplier_relationship_id) WHERE supplier_relationship_id IS NOT NULL;

COMMIT;
