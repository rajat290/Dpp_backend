-- Internal operations: assignment administration is exposed only through
-- audited SECURITY DEFINER functions. Runtime role cannot change platform roles.
BEGIN;

-- The migration owner may bypass RLS inside the narrowly scoped SECURITY DEFINER
-- routines below. The runtime dpp_app role remains subject to every RLS policy.
ALTER TABLE app_users NO FORCE ROW LEVEL SECURITY;
ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
ALTER TABLE organizations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE internal_workspace_assignments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events NO FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION admin_assert_super_admin(p_actor_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM app_users
    WHERE id = p_actor_id AND status = 'active' AND platform_role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'platform administrator permission required' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION admin_assignment_options(p_actor_id uuid)
RETURNS TABLE(workspace_id uuid, legal_name text, display_name text, status workspace_status, assigned_users bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM admin_assert_super_admin(p_actor_id);
  RETURN QUERY
    SELECT w.id, o.legal_name, o.display_name, w.status,
      (SELECT count(*) FROM internal_workspace_assignments a WHERE a.workspace_id=w.id AND a.revoked_at IS NULL)
    FROM workspaces w
    JOIN organizations o ON o.id=w.organization_id
    WHERE w.archived_at IS NULL AND w.status <> 'archived'
    ORDER BY o.display_name;
END;
$$;

CREATE OR REPLACE FUNCTION admin_list_workspace_assignments(p_actor_id uuid)
RETURNS TABLE(assignment_id uuid, workspace_id uuid, workspace_name text, assigned_user_id uuid, assigned_email text, assigned_name text, assigned_role platform_role, assigned_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM admin_assert_super_admin(p_actor_id);
  RETURN QUERY
    SELECT a.id,w.id,o.display_name,u.id,u.email,u.display_name,u.platform_role,a.assigned_at
    FROM internal_workspace_assignments a
    JOIN workspaces w ON w.id=a.workspace_id
    JOIN organizations o ON o.id=w.organization_id
    JOIN app_users u ON u.id=a.user_id
    WHERE a.revoked_at IS NULL
    ORDER BY o.display_name,u.email;
END;
$$;

CREATE OR REPLACE FUNCTION admin_assign_workspace_by_email(p_actor_id uuid, p_workspace_id uuid, p_email text)
RETURNS TABLE(assignment_id uuid, assigned_user_id uuid, assigned_email text, assigned_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user app_users%ROWTYPE;
  v_assignment internal_workspace_assignments%ROWTYPE;
BEGIN
  PERFORM admin_assert_super_admin(p_actor_id);
  IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id=p_workspace_id AND archived_at IS NULL AND status NOT IN ('archived','suspended')) THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = '23503';
  END IF;
  SELECT * INTO v_user FROM app_users
    WHERE lower(email)=lower(trim(p_email)) AND status='active'
      AND platform_role IN ('operations_admin','super_admin')
    LIMIT 1;
  IF v_user.id IS NULL THEN
    RAISE EXCEPTION 'active internal operator not found for that email' USING ERRCODE = '23503';
  END IF;
  INSERT INTO internal_workspace_assignments(workspace_id,user_id,assigned_by)
    VALUES (p_workspace_id,v_user.id,p_actor_id)
    ON CONFLICT (workspace_id,user_id) WHERE revoked_at IS NULL DO NOTHING;
  SELECT * INTO v_assignment FROM internal_workspace_assignments
    WHERE workspace_id=p_workspace_id AND user_id=v_user.id AND revoked_at IS NULL;
  INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata)
    VALUES (p_workspace_id,p_actor_id,'admin.workspace_assignment.created','workspace',p_workspace_id,
      jsonb_build_object('assignedUserId',v_user.id,'assignedEmail',v_user.email,'assignmentId',v_assignment.id));
  RETURN QUERY SELECT v_assignment.id,v_user.id,v_user.email,v_assignment.assigned_at;
END;
$$;

CREATE OR REPLACE FUNCTION admin_revoke_workspace_assignment(p_actor_id uuid, p_assignment_id uuid)
RETURNS TABLE(assignment_id uuid, workspace_id uuid, assigned_user_id uuid, revoked_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_assignment internal_workspace_assignments%ROWTYPE;
BEGIN
  PERFORM admin_assert_super_admin(p_actor_id);
  UPDATE internal_workspace_assignments AS assignment
    SET revoked_at=now()
    WHERE assignment.id=p_assignment_id AND assignment.revoked_at IS NULL
    RETURNING assignment.* INTO v_assignment;
  IF v_assignment.id IS NULL THEN
    RAISE EXCEPTION 'active assignment not found' USING ERRCODE = '23503';
  END IF;
  INSERT INTO audit_events(workspace_id,actor_user_id,action,target_type,target_id,metadata)
    VALUES (v_assignment.workspace_id,p_actor_id,'admin.workspace_assignment.revoked','workspace',v_assignment.workspace_id,
      jsonb_build_object('assignedUserId',v_assignment.user_id,'assignmentId',v_assignment.id));
  RETURN QUERY SELECT v_assignment.id,v_assignment.workspace_id,v_assignment.user_id,v_assignment.revoked_at;
END;
$$;

REVOKE ALL ON FUNCTION admin_assert_super_admin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_assignment_options(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_workspace_assignments(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_assign_workspace_by_email(uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_revoke_workspace_assignment(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_assignment_options(uuid) TO dpp_app;
GRANT EXECUTE ON FUNCTION admin_list_workspace_assignments(uuid) TO dpp_app;
GRANT EXECUTE ON FUNCTION admin_assign_workspace_by_email(uuid,uuid,text) TO dpp_app;
GRANT EXECUTE ON FUNCTION admin_revoke_workspace_assignment(uuid,uuid) TO dpp_app;

COMMIT;
