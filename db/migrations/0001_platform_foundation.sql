-- Platform foundation: identities, tenant boundaries, invitations and audit.
-- Apply with a migration runner using a database owner/migration role.
-- Runtime connections must use a separate non-owner role (see docs/platform-foundation.md).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE platform_role AS ENUM ('super_admin', 'operations_admin', 'user');
CREATE TYPE workspace_status AS ENUM ('onboarding', 'active', 'suspended', 'archived');
CREATE TYPE membership_role AS ENUM ('client_admin', 'client_contributor');
CREATE TYPE membership_status AS ENUM ('invited', 'active', 'suspended', 'revoked');
CREATE TYPE invitation_status AS ENUM ('pending', 'accepted', 'revoked', 'expired');

CREATE TABLE app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer text NOT NULL,
  subject text NOT NULL,
  email text NOT NULL,
  email_verified_at timestamptz,
  display_name text,
  platform_role platform_role NOT NULL DEFAULT 'user',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)
);

CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name text NOT NULL,
  display_name text NOT NULL,
  registration_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  country_code char(2),
  address jsonb NOT NULL DEFAULT '{}'::jsonb,
  website text,
  industry text,
  business_email text,
  phone text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE RESTRICT,
  status workspace_status NOT NULL DEFAULT 'onboarding',
  internal_owner_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (id, organization_id)
);

CREATE TABLE workspace_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  role membership_role NOT NULL,
  status membership_status NOT NULL DEFAULT 'invited',
  invited_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  joined_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id),
  UNIQUE (id, workspace_id)
);
CREATE INDEX workspace_memberships_user_status_idx ON workspace_memberships(user_id, status);
CREATE INDEX workspace_memberships_workspace_status_idx ON workspace_memberships(workspace_id, status);

CREATE TABLE internal_workspace_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  assigned_by uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (id, workspace_id)
);
CREATE UNIQUE INDEX internal_workspace_assignments_active_unique
  ON internal_workspace_assignments(workspace_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX internal_workspace_assignments_user_active_idx
  ON internal_workspace_assignments(user_id) WHERE revoked_at IS NULL;

CREATE TABLE workspace_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  email text NOT NULL,
  role membership_role NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  status invitation_status NOT NULL DEFAULT 'pending',
  invited_by uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_by uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'accepted') = (accepted_at IS NOT NULL)),
  CHECK ((status = 'accepted') = (accepted_by IS NOT NULL))
);
CREATE INDEX workspace_invitations_pending_idx ON workspace_invitations(workspace_id, expires_at)
  WHERE status = 'pending';

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces(id) ON DELETE RESTRICT,
  actor_user_id uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id uuid,
  reason text,
  request_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_workspace_time_idx ON audit_events(workspace_id, occurred_at DESC);
CREATE INDEX audit_events_actor_time_idx ON audit_events(actor_user_id, occurred_at DESC);
CREATE INDEX audit_events_target_idx ON audit_events(target_type, target_id, occurred_at DESC);

-- A workspace-bound runtime transaction sets app.workspace_id and app.user_id
-- with SET LOCAL after validating identity/membership in the API. RLS is a
-- second boundary; application authorization remains mandatory.
ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY workspaces_tenant_isolation ON workspaces
  USING (id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY organizations_tenant_isolation ON organizations
  USING (EXISTS (
    SELECT 1 FROM workspaces w
    WHERE w.organization_id = organizations.id
      AND w.id = nullif(current_setting('app.workspace_id', true), '')::uuid
  ));

ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_users FORCE ROW LEVEL SECURITY;
CREATE POLICY app_users_scoped_visibility ON app_users
  USING (
    id = nullif(current_setting('app.user_id', true), '')::uuid
    OR EXISTS (
      SELECT 1 FROM workspace_memberships m
      WHERE m.user_id = app_users.id
        AND m.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
        AND m.status = 'active'
    )
    OR EXISTS (
      SELECT 1 FROM internal_workspace_assignments a
      WHERE a.user_id = app_users.id
        AND a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
        AND a.revoked_at IS NULL
    )
  );

ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_workspace_isolation ON workspace_memberships
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    OR user_id = nullif(current_setting('app.user_id', true), '')::uuid
  )
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE internal_workspace_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE internal_workspace_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY assignments_workspace_isolation ON internal_workspace_assignments
  USING (
    workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    OR user_id = nullif(current_setting('app.user_id', true), '')::uuid
  )
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY invitations_workspace_isolation ON workspace_invitations
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_events_workspace_isolation ON audit_events
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

COMMIT;
