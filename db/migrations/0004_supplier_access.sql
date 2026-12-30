-- Supplier identities may join a customer workspace only through an explicit
-- tenant-scoped membership. Invitations are one-time, hashed capabilities.
BEGIN;

CREATE TABLE supplier_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  supplier_relationship_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  status membership_status NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, supplier_relationship_id, user_id),
  FOREIGN KEY (supplier_relationship_id, workspace_id) REFERENCES supplier_relationships(id, workspace_id) ON DELETE RESTRICT,
  UNIQUE (id, workspace_id)
);
CREATE INDEX supplier_memberships_user_active_idx ON supplier_memberships(user_id, status);

CREATE TABLE supplier_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  supplier_relationship_id uuid NOT NULL,
  email text NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  status invitation_status NOT NULL DEFAULT 'pending',
  invited_by uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_by uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (supplier_relationship_id, workspace_id) REFERENCES supplier_relationships(id, workspace_id) ON DELETE RESTRICT,
  CHECK ((status = 'accepted') = (accepted_at IS NOT NULL)),
  CHECK ((status = 'accepted') = (accepted_by IS NOT NULL))
);
CREATE INDEX supplier_invitations_pending_idx ON supplier_invitations(workspace_id, expires_at) WHERE status = 'pending';

CREATE TABLE request_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  data_request_id uuid NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  decision request_status NOT NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (data_request_id, workspace_id) REFERENCES data_requests(id, workspace_id) ON DELETE RESTRICT,
  CHECK (decision IN ('accepted', 'needs_clarification', 'closed'))
);

ALTER TABLE supplier_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_memberships_user_or_workspace ON supplier_memberships
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    OR user_id = nullif(current_setting('app.user_id', true), '')::uuid
  )
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE supplier_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY supplier_invitations_tenant_isolation ON supplier_invitations
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE request_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE request_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY request_reviews_tenant_isolation ON request_reviews
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON supplier_memberships TO dpp_app;
GRANT SELECT, INSERT, UPDATE ON supplier_invitations TO dpp_app;
GRANT SELECT, INSERT ON request_reviews TO dpp_app;

COMMIT;
