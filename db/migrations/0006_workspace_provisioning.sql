-- Workspace bootstrap is a narrow security-definer operation. It accepts only
-- the authenticated actor from transaction-local context and checks that the
-- actor is an enabled platform administrator before creating a tenant.
BEGIN;

-- These tables remain protected for the runtime role; only the migration
-- owner is allowed to bypass their RLS inside the controlled function below.
ALTER TABLE app_users NO FORCE ROW LEVEL SECURITY;
ALTER TABLE organizations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;

REVOKE INSERT ON organizations, workspaces FROM dpp_app;
GRANT SELECT, UPDATE ON organizations, workspaces TO dpp_app;

CREATE OR REPLACE FUNCTION provision_workspace(
  p_actor uuid,
  p_legal_name text,
  p_display_name text,
  p_country_code char(2),
  p_industry text,
  p_business_email text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  new_organization_id uuid := gen_random_uuid();
  new_workspace_id uuid := gen_random_uuid();
BEGIN
  IF nullif(current_setting('app.user_id', true), '')::uuid IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'actor context mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.app_users u
    WHERE u.id = p_actor AND u.status = 'active'
      AND u.platform_role IN ('super_admin', 'operations_admin')
  ) THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;
  IF length(btrim(p_legal_name)) < 2 OR length(btrim(p_display_name)) < 2 THEN
    RAISE EXCEPTION 'invalid organization name' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.organizations(id, legal_name, display_name, country_code, industry, business_email)
  VALUES (new_organization_id, btrim(p_legal_name), btrim(p_display_name), p_country_code, p_industry, p_business_email);
  INSERT INTO public.workspaces(id, organization_id, status, internal_owner_id)
  VALUES (new_workspace_id, new_organization_id, 'onboarding', p_actor);
  PERFORM set_config('app.workspace_id', new_workspace_id::text, true);
  INSERT INTO public.internal_workspace_assignments(workspace_id, user_id, assigned_by)
  VALUES (new_workspace_id, p_actor, p_actor);
  INSERT INTO public.audit_events(workspace_id, actor_user_id, action, target_type, target_id)
  VALUES (new_workspace_id, p_actor, 'workspace.created', 'workspace', new_workspace_id);
  PERFORM set_config('app.workspace_id', '', true);
  RETURN new_workspace_id;
END;
$$;
REVOKE ALL ON FUNCTION provision_workspace(uuid, text, text, char(2), text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION provision_workspace(uuid, text, text, char(2), text, text) TO dpp_app;

COMMIT;
